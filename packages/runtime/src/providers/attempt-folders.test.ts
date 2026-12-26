import { readdir, readFile, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { callArming } from "@babojubot/process/call-arming";
import { awaitedLater } from "@babojubot/process/test-cleanup";
import { entryState, loggedDiagnostics } from "@babojubot/process/test-support";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAntigravityProvider as unownedAntigravityProvider } from "./antigravity.ts";
import { attemptFolder } from "./attempt-folder.ts";
import { RuntimeFailure } from "./runtime-failure.ts";
import { createClaudeProvider as unownedClaudeProvider } from "./claude.ts";
import { createOpenCodeProvider as unownedOpenCodeProvider } from "./opencode.ts";
import {
  request,
  antigravityCallLimits,
  claudeCallLimits,
  openCodeCallLimits,
} from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 실행 시도 시험 폴더가 만들어지기까지. */
    ATTEMPT_FOLDERS_FOLDER: Record<string, never>;
    /** 실행 시도 시험의 파일 읽기·쓰기·목록. */
    ATTEMPT_FOLDERS_IO: Record<string, never>;
    /** 실행 시도 폴더의 자격 증명 사본 쓰기가 끝나기까지. */
    ATTEMPT_FOLDERS_CREDENTIAL: Record<string, never>;
    /** 실행 시도 폴더 지우기가 끝나기까지. */
    ATTEMPT_FOLDERS_REMOVE: Record<string, never>;
  }
}

/** 띄운 실행의 표식(기록의 이름)과 그 프로그램에 준 환경을 받는다. */
const launches = callArming<(run: string, env: NodeJS.ProcessEnv) => void>();
// 이 파일이 띄우는 트리는 공용 실행 경계 대역이 띄운 직후 정리에 맡긴다. 장면(`treeScene`)으로 제품의 끄기를 실패로 답하게 한다.
vi.mock("@babojubot/process", async (original) => {
  const owning = (await import("./test-folders.ts")).owningLaunchTree(
    await original<typeof import("@babojubot/process")>()
  );
  const launchTree = ((options: Parameters<typeof owning.launchTree>[0]) => {
    const told = launches.current();
    const { record, env } = options;
    if (!told || !record) return owning.launchTree(options);
    return owning.launchTree({
      ...options,
      record: {
        ...record,
        save(identity) {
          told(identity.lease, env ?? {});
          record.save(identity);
        },
      },
    });
  }) as typeof owning.launchTree;
  return { ...owning, launchTree };
});
// 실행 시도 폴더와 Antigravity 기록 폴더의 지우기를 Windows에서 파일이 잠깐 잠겼을 때와 같은 EBUSY로, 다시 시도해도 계속 실패하게 한다.
// 설정 파일 쓰기 실패도 같은 방법으로 만든다.
// 결함은 그 시험이 고른 폴더(`in`)에서 제품이 `makeFolder`로 만든 정확한 경로에만 걸고, 이름으로 고르지 않는다.
type Fault = {
  /** 제품이 이 폴더 바로 아래에 `makeFolder`로 만든 폴더에 건다. */
  in: string;
  /** 그 폴더의 지우기가 실패하거나(`remove`), 그 폴더 안의 이 상대 경로 쓰기가 실패한다. */
  fails: "remove" | { write: string };
  /** 대역이 이 결함으로 만든 정확한 경로(만든 순간 적는다). */
  made: string[];
  /** 결함이 실제로 걸린 정확한 경로(실패시킬 때마다 적는다: 제품의 다시 시도도 남음). 시험은 결함이 그 대상에서 났음을 이것으로 본다. */
  failedAt: string[];
};
/**
 * 그 시험만의 경로로 고를 수 없는 결함(공유 임시 폴더에 생기는 폴더)은 그 시험이 부른 제품 호출에 묶는다.
 * 대역은 불린 순간 `faultCalls.current()`로 그 호출의 결함을 잡고, 그 호출이 만드는 폴더는 만들기 전에 폴더 정리에 등록한다.
 */
const faultCalls = callArming<Fault>();
const inject = vi.hoisted(() => ({
  fault: undefined as Fault | undefined,
  /** 끝난 파일 쓰기의 이름(실제 쓰기가 이행한 뒤 넣는다). */
  written: [] as string[],
  /** 지우기마다 그 대상과, 불린 순간 이미 끝나 있던 쓰기의 이름(첫 await 전에 기록한다). */
  removed: vi.fn<(target: string, writtenBefore: string[]) => void>(),
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const real = await importOriginal<typeof import("node:fs/promises")>();
  const rm: typeof real.rm = async (target, options) => {
    const fault = inject.fault ?? faultCalls.current();
    inject.removed(String(target), [...inject.written]);
    if (fault?.fails === "remove" && fault.made.includes(String(target))) {
      fault.failedAt.push(String(target));
      throw Object.assign(new Error(`EBUSY: resource busy or locked, rm`), {
        code: "EBUSY",
      });
    }
    return real.rm(target, options);
  };
  const writeFile: typeof real.writeFile = async (target, ...rest) => {
    // 기록 칸은 불린 순간 잡는다. 쓰기가 끝난 뒤 칸을 다시 찾으면 그 사이 대역 되돌리기가 바꿔 끼운 다음 시험의 칸에 남는다.
    const { written } = inject;
    const fault = inject.fault ?? faultCalls.current();
    const fails = fault?.fails;
    if (
      fault &&
      typeof fails === "object" &&
      fault.made.some(
        (folder) => path.join(folder, fails.write) === String(target)
      )
    ) {
      fault.failedAt.push(String(target));
      throw Object.assign(new Error("ENOSPC: no space left on device"), {
        code: "ENOSPC",
      });
    }
    await real.writeFile(target, ...rest);
    written.push(path.basename(String(target)));
  };
  return { ...real, rm, writeFile, default: { ...real, rm, writeFile } };
});
// 만들기와 결함의 기록을 한 동기 구간에서 한다. 경로로 고른 결함(`inject.fault`)의 폴더는 그 시험의 폴더(`root`) 아래에 생겨 그
// 폴더의 정리가 지운다. 무장의 문맥에서 만드는 폴더는 만들기 전에 그 무장을 맡은 폴더 정리에 등록하고(끝난 무장이나 닫힌 정리면
// 만들지 않고 던진다), 그 정리가 쓰는 것을 모두 놓은 뒤에 지운다.
vi.mock("./owned-folder.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./owned-folder.ts")>();
  const makeFolder: typeof real.makeFolder = (options) => {
    const record = (fault: Fault | undefined) => {
      const made = real.makeFolder(options);
      if (fault && options.parent === fault.in) fault.made.push(made.path);
      return made;
    };
    const { fault } = inject;
    if (fault) return record(fault);
    return (
      faultCalls.acquire(
        record,
        { removeFolders: (made) => [made.path] },
        "a folder the armed call made"
      ) ?? record(undefined)
    );
  };
  return { ...real, makeFolder };
});

const folders = testFolders({ tier: "process" });
const providers = providerOwnership(folders);
const createClaudeProvider = providers.owning(
  unownedClaudeProvider,
  claudeCallLimits
);
const createOpenCodeProvider = providers.owning(
  unownedOpenCodeProvider,
  openCodeCallLimits
);
const createAntigravityProvider = providers.owning(
  unownedAntigravityProvider,
  antigravityCallLimits
);

/** 무장은 호출 전에 폴더 정리에 맡겨, 정리의 첫 동기 단계에서 끝나고 진행 중인 만들기를 기다린 뒤 무장이 만든 폴더를 지운다. */
function armedRun<T>(fault: Fault, call: () => T): T {
  return faultCalls.run(fault, call, folders);
}

// 대역 칸 되돌리기는 그 시험의 폴더 정리 사슬 안의 단계다: 시험마다 맨 먼저 맡겨 맨 나중에 놓으므로, 버려진 제품 호출을 멈추고 그
// 돌아옴을 확인한 뒤에 칸을 되돌린다(다른 hook의 순서에 기대지 않는다).
beforeEach(() => {
  folders.own(async () => {
    inject.fault = undefined;
    inject.written = [];
    inject.removed.mockReset();
    vi.restoreAllMocks();
  }, "the file system double's reset");
});

const control = () => ({
  signal: new AbortController().signal,
  emit: async () => {},
});

function diagnostics() {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  const error = vi.spyOn(console, "error").mockImplementation(() => {});
  const calls = () => [...warn.mock.calls, ...error.mock.calls];
  return {
    calls,
    lines: () =>
      calls().map((call) => call.map((part) => String(part)).join(" ")),
  };
}

/** 지우지 못한 실행 시도 폴더 하나가 그대로 남고, 남긴 줄 하나가 그 폴더와 원인 코드를 함께 담는다. */
function expectLeftFolder(
  fault: Fault,
  calls: readonly (readonly unknown[])[],
  about: { kind: string; connection: string; runId: string }
) {
  expect(fault.made).toHaveLength(1);
  expect([...new Set(fault.failedAt)]).toEqual(fault.made);
  expect(fault.made.map((folder) => entryState(folder))).toEqual(["present"]);
  expect(loggedDiagnostics(calls)).toEqual([
    {
      event: "provider.attempt-folder-kept",
      fields: { ...about, folder: fault.made[0] },
      cause: "EBUSY",
    },
  ]);
  expect(JSON.stringify(calls)).not.toContain("private-run-token");
}

async function attemptFolders(root: string): Promise<string[]> {
  const found: string[] = [];
  for (const entry of await folders.step("ATTEMPT_FOLDERS_IO", () =>
    readdir(root, {
      withFileTypes: true,
      recursive: true,
    })
  ))
    if (entry.isDirectory() && entry.name.startsWith("attempt-"))
      found.push(path.join(entry.parentPath, entry.name));
  return found;
}

/** 연결에 남은 실행 기록이 적은 폴더 기록과, 남은 폴더 기록 모두. */
async function recordsLeft(root: string, connection: string) {
  const directory = path.join(root, "providers", connection, "processes");
  const names = await folders.step("ATTEMPT_FOLDERS_IO", () =>
    readdir(directory)
  );
  const read = (extension: string) =>
    Promise.all(
      names
        .filter((name) => name.endsWith(extension))
        .map(async (name) => ({
          name: path.basename(name, extension),
          written: JSON.parse(
            await folders.step("ATTEMPT_FOLDERS_IO", () =>
              readFile(path.join(directory, name), "utf8")
            )
          ) as Record<string, unknown>,
        }))
    );
  const recorded = await read(".folder");
  const runs = await read(".json");
  return {
    folders: recorded.map(({ written }) => written),
    /** 실행 기록마다 그 이름과, 그 기록이 적은 폴더의 경로. 폴더 기록이 없는 이름은 그대로 둔다. */
    runs: runs.map(({ name, written }) => ({
      run: name,
      folders: (written.folders as string[]).map(
        (name) =>
          recorded.find((folder) => folder.name === name)?.written.path ?? name
      ),
    })),
  };
}
async function leftRecords(root: string, connection: string) {
  const left = await recordsLeft(root, connection);
  return {
    folders: left.folders,
    usedByRuns: left.runs.map((run) => run.folders),
  };
}

/** 답 하나를 내고 끝나는 Antigravity 실행 시도. */
async function antigravity(root: string) {
  const fixture = path.join(root, "fixture.json");
  const rpc = (id: number, body: Record<string, unknown>) => ({
    frame: { jsonrpc: "2.0", id, ...body },
  });
  await folders.step("ATTEMPT_FOLDERS_IO", () =>
    writeFile(
      fixture,
      JSON.stringify({
        version: "9.9.9",
        argv: { acp: true, "--dangerously-skip-permissions": true },
        steps: [
          { input: { method: "initialize" } },
          rpc(1, { result: { protocolVersion: 1 } }),
          { input: { method: "session/new" } },
          rpc(2, { result: { sessionId: "saved" } }),
          {
            input: {
              method: "session/prompt",
              params: { sessionId: "saved" },
            },
          },
          rpc(3, { result: { stopReason: "end_turn" } }),
          { inputEnd: true },
          { exit: 0 },
        ],
      })
    )
  );
  const provider = createAntigravityProvider({
    dataDir: root,
    command: [
      process.execPath,
      path.resolve("test-fixtures/replay.mjs"),
      fixture,
    ],
  });
  const input = {
    ...request(),
    workspace: { cwd: root, organization: root, personal: root, peers: [] },
  };
  return { provider, input };
}

describe("an attempt folder that cannot be removed", () => {
  it("keeps a finished Claude Code run's result and records the folder", async () => {
    const root = await folders.within(
      folders.make("babojubot-claude-"),
      "ATTEMPT_FOLDERS_FOLDER"
    );
    await folders.step("ATTEMPT_FOLDERS_IO", async () => {
      await mkdir(path.join(root, "providers/claude"), { recursive: true });
      await writeFile(
        path.join(root, "providers/claude/setup-token"),
        "synthetic-login",
        { mode: 0o600 }
      );
    });
    const provider = createClaudeProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/replay.mjs"),
        path.resolve("test-fixtures/claude-finish.synthetic.json"),
      ],
    });
    const input = request();
    const { calls: loggedCalls } = diagnostics();
    const fault: Fault = {
      in: path.join(
        root,
        "providers",
        "claude",
        "organizations",
        input.identity.organizationId
      ),
      fails: "remove",
      made: [],
      failedAt: [],
    };
    inject.fault = fault;

    const result = await folders.within(
      provider.adapter.execute(input, control()),
      "PROVIDER_EXECUTE"
    );

    expect(result.stopReason).toBe("completed");
    expectLeftFolder(fault, loggedCalls(), {
      kind: "attempt folder",
      connection: "claude",
      runId: input.identity.runId,
    });
    expect(await leftRecords(root, "claude")).toEqual({
      folders: [{ path: fault.made[0], container: false }],
      usedByRuns: [],
    });
  });

  it("keeps a finished OpenCode run's result and records the folder", async () => {
    const root = await folders.within(
      folders.make("opencode-test-"),
      "ATTEMPT_FOLDERS_FOLDER"
    );
    const provider = createOpenCodeProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/opencode-simulator.mjs"),
      ],
    });
    const input = request();
    const { calls: loggedCalls } = diagnostics();
    // 연결 폴더의 OpenCode 서버는 로그인을 옮길 때만 쓰므로, 실행 시도 폴더는 조직 폴더 바로 아래에 생긴다.
    const fault: Fault = {
      in: path.join(
        root,
        "providers",
        "opencode",
        "organizations",
        input.identity.organizationId
      ),
      fails: "remove",
      made: [],
      failedAt: [],
    };
    inject.fault = fault;

    const result = await folders.within(
      provider.adapter.execute(input, control()),
      "PROVIDER_EXECUTE"
    );

    expect(result.stopReason).toBe("completed");
    expectLeftFolder(fault, loggedCalls(), {
      kind: "attempt folder",
      connection: "opencode",
      runId: input.identity.runId,
    });
    expect(await leftRecords(root, "opencode")).toEqual({
      folders: [{ path: fault.made[0], container: false }],
      usedByRuns: [],
    });
  });

  it("keeps a finished Antigravity run's result and records its log folder", async () => {
    const root = await folders.within(
      folders.make("agy-acp-"),
      "ATTEMPT_FOLDERS_FOLDER"
    );
    const { provider, input } = await antigravity(root);
    const { calls: loggedCalls } = diagnostics();
    // Antigravity의 기록 폴더는 이 컴퓨터의 임시 폴더 바로 아래에 생긴다. 그 폴더는 시험끼리 같아 경로로 가를 수 없으므로, 결함을 이
    // 시험이 부른 제품 호출에 묶는다(앞 시험의 늦은 만들기는 그 호출의 문맥이 아니라 걸리지 않는다).
    const fault: Fault = {
      in: tmpdir(),
      fails: "remove",
      made: [],
      failedAt: [],
    };

    const result = await folders.within(
      armedRun(fault, () => provider.adapter.execute(input, control())),
      "PROVIDER_EXECUTE"
    );

    expect(result.stopReason).toBe("completed");
    expectLeftFolder(fault, loggedCalls(), {
      kind: "log folder",
      connection: "antigravity",
      runId: input.identity.runId,
    });
    expect(await leftRecords(root, "antigravity")).toEqual({
      folders: [{ path: fault.made[0], container: false }],
      usedByRuns: [],
    });
  });
});

describe("an OpenCode server that cannot be prepared", () => {
  it("leaves no attempt folder when writing its configuration fails", async () => {
    const root = await folders.within(
      folders.make("opencode-test-"),
      "ATTEMPT_FOLDERS_FOLDER"
    );
    const provider = createOpenCodeProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/opencode-simulator.mjs"),
      ],
    });
    const input = request();
    const fault: Fault = {
      in: path.join(
        root,
        "providers",
        "opencode",
        "organizations",
        input.identity.organizationId
      ),
      fails: {
        write: path.join("plugins", "babojubot-organization-keys.js"),
      },
      made: [],
      failedAt: [],
    };
    inject.fault = fault;

    const result = await folders.within(
      provider.adapter.execute(input, control()),
      "PROVIDER_EXECUTE"
    );

    expect(fault.made).toHaveLength(1);
    expect(fault.failedAt).toEqual([
      path.join(fault.made[0]!, "plugins", "babojubot-organization-keys.js"),
    ]);
    expect(result.stopReason).toBe("failed");
    expect(await attemptFolders(root)).toEqual([]);
  });
});

// 끝을 확인하지 못한(`done.ended`가 거짓) 실행 시도의 폴더는 그 프로그램이 아직 쓸 수 있어, 제품이 넣은 자격 증명 사본만 지운다.
// Claude Code의 자격 증명 사본은 조직 도구 토큰이 든 MCP 설정이다.
// 공용 실행 경계 대역이 제품의 끄기를 실패로 답하게 해(트리는 실제로 끈다) 그런 실행 시도를 결정적으로 만든다.
describe("an attempt whose programs were not confirmed ended", () => {
  async function claude(command: [string, ...string[]]) {
    const root = await folders.within(
      folders.make("babojubot-claude-"),
      "ATTEMPT_FOLDERS_FOLDER"
    );
    await folders.step("ATTEMPT_FOLDERS_IO", async () => {
      await mkdir(path.join(root, "providers/claude"), { recursive: true });
      await writeFile(
        path.join(root, "providers/claude/setup-token"),
        "synthetic-login",
        { mode: 0o600 }
      );
    });
    return { root, provider: createClaudeProvider({ dataDir: root, command }) };
  }

  it("keeps the Claude Code attempt folder without its credential copy, and says where and why", async () => {
    const { root, provider } = await claude([
      process.execPath,
      path.resolve("test-fixtures/replay.mjs"),
      path.resolve("test-fixtures/claude-finish.synthetic.json"),
    ]);
    const input = request();
    const { lines: logged, calls: loggedCalls } = diagnostics();

    await folders.within(
      providers.treeScene({ failProductStop: "after-stopping" }, () =>
        provider.adapter.execute(input, control())
      ),
      "PROVIDER_EXECUTE"
    );

    const kept = await attemptFolders(root);
    expect(kept).toHaveLength(1);
    expect(
      await folders.step("ATTEMPT_FOLDERS_IO", () => readdir(kept[0]!))
    ).toEqual(["instructions.md"]);
    expect(loggedDiagnostics(loggedCalls())).toEqual([
      {
        event: "provider.attempt-folder-retained",
        fields: {
          kind: "attempt folder",
          connection: "claude",
          runId: input.identity.runId,
          folder: kept[0],
          causes: ["TREE_LEFT"],
          credentialCopies: 1,
          credentialRemovalFailures: [],
        },
      },
      { event: "provider.tree-stop-failed", cause: "TREE_LEFT" },
    ]);
    expect(logged().join("\n")).not.toContain("private-run-token");
    expect(await leftRecords(root, "claude")).toEqual({
      folders: [{ path: kept[0], container: false }],
      usedByRuns: [kept],
    });
  });

  it("names each OpenCode server's attempt folder in the record of that server", async () => {
    const root = await folders.within(
      folders.make("opencode-test-"),
      "ATTEMPT_FOLDERS_FOLDER"
    );
    const provider = createOpenCodeProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/opencode-simulator.mjs"),
      ],
    });
    diagnostics();
    // 서버마다 자기에게 준 설정 폴더와, 그 실행의 기록 이름.
    const given: { run: string; folder: string }[] = [];
    const execute = () =>
      folders.within(
        launches.run(
          (run, env) => given.push({ run, folder: env.OPENCODE_CONFIG_DIR! }),
          () => provider.adapter.execute(request(), control()),
          folders
        ),
        "PROVIDER_EXECUTE"
      );
    await providers.treeScene(
      { failProductStop: "after-stopping" },
      async () => {
        await execute();
        await execute();
      }
    );
    expect(given).toHaveLength(2);
    expect(new Set(given.map(({ folder }) => folder)).size).toBe(2);
    const { runs } = await recordsLeft(root, "opencode");
    expect(runs).toHaveLength(2);
    expect(runs).toEqual(
      expect.arrayContaining(
        given.map(({ run, folder }) => ({ run, folders: [folder] }))
      )
    );
    expect(given.map(({ folder }) => entryState(folder))).toEqual([
      "present",
      "present",
    ]);
  });

  it("names the Antigravity log folder in the run's record", async () => {
    const root = await folders.within(
      folders.make("agy-acp-"),
      "ATTEMPT_FOLDERS_FOLDER"
    );
    const { provider, input } = await antigravity(root);
    diagnostics();
    const watched: Fault = {
      in: tmpdir(),
      fails: { write: "nothing" },
      made: [],
      failedAt: [],
    };
    await folders.within(
      providers.treeScene({ failProductStop: "after-stopping" }, () =>
        armedRun(watched, () => provider.adapter.execute(input, control()))
      ),
      "PROVIDER_EXECUTE"
    );
    expect(watched.made).toHaveLength(1);
    expect(await leftRecords(root, "antigravity")).toEqual({
      folders: [{ path: watched.made[0], container: false }],
      usedByRuns: [watched.made],
    });
  });

  it("removes the folder of an attempt whose program could not start, since nothing is left to use it", async () => {
    const { root, provider } = await claude([
      path.resolve("test-fixtures/no-such-program"),
    ]);
    const { calls: loggedCalls } = diagnostics();

    const result = await folders.within(
      provider.adapter.execute(request(), control()),
      "PROVIDER_EXECUTE"
    );

    expect(result.stopReason).toBe("failed");
    expect(await attemptFolders(root)).toEqual([]);
    // 폴더를 남겼다는 줄은 없다.
    expect(loggedDiagnostics(loggedCalls())).toEqual([
      {
        event: "provider.program-not-started",
        fields: { failure: { code: "NOT_STARTED", errno: "ENOENT" } },
        cause: "ENOENT",
      },
    ]);
  });
});

// 얻은 뒤에 정리에 등록받으면 지우기가 시작된 뒤의 등록이 정리 밖에 남으므로, 실행 시도 폴더가 프로그램 띄우기와 자격 증명 사본 쓰기를 스스로 한다.
describe("an attempt folder being removed", () => {
  const expectRemovingError = (reason: unknown) => {
    expect(reason).toEqual(
      failureOf(RuntimeFailure, { code: "attempt_folder_removing" })
    );
  };
  /** 끝을 확인한 프로그램 하나(지우기가 폴더를 통째로 지우는 길). */
  const endedProgram = () => ({
    end: vi.fn(),
    done: Promise.resolve({ ended: true, causes: [] as string[] }),
  });
  const made = async () => {
    const home = await folders.within(
      folders.make("attempt-removing-"),
      "ATTEMPT_FOLDERS_FOLDER"
    );
    const attempt = attemptFolder(
      { home, parent: home, name: "attempt", container: false },
      { kind: "attempt folder", connection: "test" }
    );
    return { folder: attempt.path, attempt };
  };

  it("starts no program and writes no credential copy once its removal began", async () => {
    const { folder, attempt } = await made();
    let first!: Promise<void>;
    const removing = awaitedLater(
      folders.step("ATTEMPT_FOLDERS_REMOVE", () => (first = attempt.remove()))
    );
    const start = vi.fn(endedProgram);
    let thrown: unknown;
    try {
      attempt.usedBy(start);
    } catch (error) {
      thrown = error;
    }
    expectRemovingError(thrown);
    expect(start).not.toHaveBeenCalled();
    const refused = await folders.rejection(
      folders.acquire(
        () => attempt.credential("auth.json", "secret"),
        "ends by itself",
        "the refused credential copy"
      ),
      "ATTEMPT_FOLDERS_CREDENTIAL"
    );
    expectRemovingError(refused);
    expect(attempt.remove()).toBe(first);
    await removing;
    expect(inject.written).toEqual([]);
    expect(
      await folders.step("ATTEMPT_FOLDERS_IO", () =>
        readdir(path.dirname(folder))
      )
    ).not.toContain(path.basename(folder));
  });

  it("removes the folder only after a credential copy being written has been written", async () => {
    const { folder, attempt } = await made();
    attempt.usedBy(endedProgram);
    // 결과를 만들 때 바로 맡겨 두고 거절은 지우기가 끝난 뒤에 받는다(거절을 처리하지 않은 채 두지 않는다).
    const writing = awaitedLater(
      folders.rejection(
        folders.acquire(
          () => attempt.credential("auth.json", "secret"),
          "ends by itself",
          "the credential copy being written"
        ),
        "ATTEMPT_FOLDERS_CREDENTIAL"
      )
    );
    const removing = folders.step("ATTEMPT_FOLDERS_REMOVE", () =>
      attempt.remove()
    );
    await removing;
    const removals = inject.removed.mock.calls.filter(
      ([target]) => target === folder
    );
    expect(removals[0]).toEqual([folder, ["auth.json"]]);
    expectRemovingError(await writing);
    expect(
      await folders.step("ATTEMPT_FOLDERS_IO", () =>
        readdir(path.dirname(folder))
      )
    ).not.toContain(path.basename(folder));
  });
});
