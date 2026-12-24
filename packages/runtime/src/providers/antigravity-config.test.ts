import { execFile } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import { failureOf, ownedSpy, testFolders } from "@babojubot/process/testing";
import { beforeEach, expect, it, vi } from "vitest";
import {
  cleanupAntigravityWorkspaces,
  createAntigravityProvider as unownedAntigravityProvider,
} from "./antigravity.ts";
import {
  clearOwnedConfig,
  ConfigNotCleared,
  configScriptFile,
  describeCleanup,
  ownerMark,
  readCleanupReasons,
  type CleanupReason,
} from "./antigravity-config.ts";
import { permissionDenial, stageTierMs } from "@babojubot/process/test-support";
import { request, antigravityCallLimits } from "./test-support.ts";
import { providerOwnership } from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** Antigravity 설정 시험 폴더가 만들어지기까지. */
    AGY_CONFIG_FOLDER: Record<string, never>;
    /** 맡긴 설정 정리 스크립트 실행이 끝나기까지. */
    AGY_CONFIG_RUN: Record<string, never>;
    /** 설정 시험의 파일 읽기·쓰기·경로 확인. */
    AGY_CONFIG_READ: Record<string, never>;
  }
}

/**
 * 그 시험의 작업 폴더에서 도는 설정 스크립트의 `runTree` 결과만 `result`로 갈음하고, 그 밖의 실행은 실제로 돈다.
 * `ran`은 시험이 그 실행에서 실제로 갈음했는지 보려고 남긴다.
 */
let tree:
  { cwd: string; script: string; result: unknown; ran: string[] } | undefined;
vi.mock("@babojubot/process", async (importOriginal) => {
  const real = await importOriginal<typeof import("@babojubot/process")>();
  return {
    ...real,
    runTree: (...args: Parameters<typeof real.runTree>) => {
      // 갈음은 불린 순간(대역 몸 안) 읽는다.
      const [options] = args;
      if (
        !tree ||
        options.cwd !== tree.cwd ||
        options.args?.[0] !== tree.script
      )
        return real.runTree(...args);
      tree.ran.push(options.cwd);
      return Promise.resolve(tree.result);
    },
  };
});
/** 상한에 닿아 끈 명령은 끈 이유(`stopped`)와 그 트리를 끝낸 신호를 함께 가질 수 있다. */
const stoppedBySignal = () => ({
  started: true,
  code: null,
  signal: "SIGKILL",
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  stopped: "limit",
  excess: { stdout: false, stderr: false },
});
const folders = testFolders({ tier: "process" });
beforeEach(() => {
  folders.restore(() => {
    tree = undefined;
  }, "the runTree double reset");
});
const providers = providerOwnership(folders);
const createAntigravityProvider = providers.owning(
  unownedAntigravityProvider,
  antigravityCallLimits
);
const ownedLeftover = JSON.stringify({ babojubotOwner: ownerMark });
const ownedFolder = () =>
  folders.within(folders.make("agy-config-"), "AGY_CONFIG_FOLDER");
async function workspace(created?: string) {
  created ??= await ownedFolder();
  const root = await folders.step("AGY_CONFIG_READ", () => realpath(created));
  const cwd = path.join(root, "organizations/one/shared");
  const agents = path.join(cwd, ".agents");
  const otherCwd = path.join(root, "organizations/two/shared");
  const otherAgents = path.join(otherCwd, ".agents");
  await folders.step("AGY_CONFIG_READ", async () => {
    await mkdir(agents, { recursive: true });
    await mkdir(otherAgents, { recursive: true });
  });
  const execute = () =>
    createAntigravityProvider({
      dataDir: root,
      command: [
        process.execPath,
        path.resolve("test-fixtures/quirky-cli.synthetic.mjs"),
        "antigravity",
        "plain",
      ],
    }).adapter.execute(
      {
        ...request(),
        workspace: { cwd, organization: cwd, personal: cwd, peers: [] },
      },
      { signal: new AbortController().signal, emit: async () => {} }
    );
  return {
    root,
    cwd,
    agents,
    otherAgents,
    config: path.join(agents, "mcp_config.json"),
    otherConfig: path.join(otherAgents, "mcp_config.json"),
    execute,
  };
}

// 스크립트의 파일 작업(작업 폴더 옮기기와 node:fs/promises의 확인·열기·지우기) 앞마다 끼어든다.
// `syncBuiltinESMExports`는 바꾼 함수가 스크립트가 가져오는 ES module(@babojubot/files 포함)에도 보이게 한다.
const interrupt = `{
  const fs = process.getBuiltinModule("node:fs");
  const plan = JSON.parse(process.env.PLAN);
  let step = 0, busy = false;
  const quietly = (work) => {
    busy = true;
    try { work(); } catch {}
    busy = false;
  };
  const tick = () => {
    if (busy) return;
    step++;
    if (step === plan.swapAt)
      quietly(() => {
        fs.renameSync(plan.from, plan.from + "-kept");
        fs.symlinkSync(plan.to, plan.from, "dir");
      });
    if (step === plan.restoreAt)
      quietly(() => {
        fs.unlinkSync(plan.from);
        fs.renameSync(plan.from + "-kept", plan.from);
      });
  };
  for (const name of ["lstat", "stat", "open", "readdir", "unlink"]) {
    const real = fs.promises[name];
    fs.promises[name] = (...args) => { tick(); return real(...args); };
  }
  const chdir = process.chdir;
  process.chdir = (directory) => { tick(); chdir(directory); };
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
}
`;
const script = (
  cwd: string,
  plan: Record<string, unknown> = {},
  preload = interrupt
) =>
  folders.step(
    "AGY_CONFIG_RUN",
    () => {
      const done = Promise.withResolvers<{ status: number; stderr: string }>();
      let endChild = async () => {};
      const child = folders.ownChild(() =>
        execFile(
          process.execPath,
          [
            "--import",
            `data:text/javascript,${encodeURIComponent(preload)}`,
            configScriptFile,
            JSON.stringify([ownerMark]),
          ],
          {
            cwd,
            env: {
              ...(process.env.SystemRoot
                ? { SystemRoot: process.env.SystemRoot }
                : {}),
              PLAN: JSON.stringify(plan),
            },
          },
          (error, _stdout, stderr) => {
            const result = {
              status: error
                ? typeof error.code === "number"
                  ? error.code
                  : -1
                : 0,
              stderr: String(stderr),
            };
            void endChild().then(() => done.resolve(result), done.reject);
          }
        )
      );
      endChild = () => folders.end(child);
      // 계획에 따라 자식은 입력을 읽기 전에 끝날 수 있다. 그때의 쓰기 오류(EPIPE)는 예상된 것이며 결과는 종료 코드로 본다.
      child.stdin!.on("error", () => {});
      child.stdin!.end();
      return done.promise;
    },
    { cap: stageTierMs.boot }
  );
const moments = (last: number) => {
  const plans: { swapAt: number; restoreAt: number }[] = [];
  for (let swapAt = 1; swapAt <= last; swapAt++)
    for (let restoreAt = swapAt + 1; restoreAt <= last + 1; restoreAt++)
      plans.push({ swapAt, restoreAt });
  return plans;
};
/** 바꿔치기 시험이 도는 마지막 작업 번호. */
const lastMoment = 10;

it("never removes another organization's file when .agents is swapped at any moment", async () => {
  const results: number[] = [];
  // 순간마다 새 작업 폴더를 쓰되 한 소유 폴더 아래에 두어, 정리에서 그 폴더 하나만 지운다.
  const base = await ownedFolder();
  for (const plan of moments(lastMoment)) {
    const { cwd, agents, config, otherAgents, otherConfig } = await workspace(
      await folders.step("AGY_CONFIG_READ", () =>
        mkdtemp(path.join(base, "moment-"))
      )
    );
    await folders.step("AGY_CONFIG_READ", async () => {
      await writeFile(config, ownedLeftover);
      await writeFile(otherConfig, ownedLeftover);
    });
    const { status } = await script(cwd, {
      ...plan,
      from: agents,
      to: otherAgents,
    });
    expect(
      await folders.step("AGY_CONFIG_READ", () => readFile(otherConfig, "utf8"))
    ).toBe(ownedLeftover);
    results.push(status);
  }
  expect(results).toContain(0);
  expect(results.some((status) => status !== 0)).toBe(true);
});

// 사용자(이 컴퓨터의 Antigravity 실행)가 편집기처럼 다 쓴 임시 파일을 같은 이름으로 옮겨 새 설정을 저장하는 장면을 끼운다.
// `plan.at`이 "removal"이면 처음 지우는 작업 앞, "name"이면 설정 이름을 옮기거나 지우는 처음 작업 앞이다.
const userSave = `{
  const fs = process.getBuiltinModule("node:fs");
  const plan = JSON.parse(process.env.PLAN);
  let saved = false;
  for (const name of ["rename", "unlink"]) {
    const real = fs.promises[name];
    fs.promises[name] = (...args) => {
      const due = plan.at === "removal" ? name === "unlink" : String(args[0]) === "mcp_config.json";
      if (!saved && due) {
        saved = true;
        fs.writeFileSync(".user-save", plan.content);
        fs.renameSync(".user-save", "mcp_config.json");
      }
      return real(...args);
    };
  }
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
}
`;

/** 정리 스크립트가 지우지 못한 까닭을 남긴 줄(한 줄에 JSON 하나). 서버는 이 구조만 기록한다. */
const reasons = (stderr: string) =>
  stderr
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as unknown);

// 정리는 우리 표시를 확인한 파일만 지우므로 확인한 뒤 같은 이름에 저장된 새 설정은 지우지 않는다.
// 지우기 전에 저장됐으면 옛 설정은 이미 사라졌고 지울 것은 옮긴 이름의 우리 파일이라 정리가 끝난 것(0)이다.
// 옮기기 전에 저장됐으면 옮긴 것이 사용자 설정이라 되돌리고, 옛 설정을 정리하지 못했으므로 3과 그 까닭을 남긴다.
it.each([
  ["right before the removal", "removal", 0, []],
  [
    "right before the name is first moved or removed",
    "name",
    3,
    [{ reason: "restored", name: "mcp_config.json" }],
  ],
])(
  "keeps a configuration the user saved under the same name %s",
  async (_moment, at, status, why) => {
    const { cwd, agents, config } = await workspace();
    await folders.step("AGY_CONFIG_READ", () =>
      writeFile(config, ownedLeftover)
    );
    const saved = '{"mcpServers":{"mine":{}}}';
    const ended = await script(cwd, { at, content: saved }, userSave);
    expect(ended.status).toBe(status);
    expect(reasons(ended.stderr)).toEqual(why);
    const [configContent, names] = await folders.step(
      "AGY_CONFIG_READ",
      async () => [await readFile(config, "utf8"), await readdir(agents)]
    );
    expect(configContent).toBe(saved);
    // 정리가 옮겨 둔 것을 남기지 않는다.
    expect(names).toEqual(["mcp_config.json"]);
  }
);

it.each([
  ["empty", ""],
  ["unfinished", '{"mcpServers"'],
  ["unmarked", '{"mcpServers":{}}'],
])(
  "keeps an %s file without our mark, on a run and at server start",
  async (_name, content) => {
    const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    const { root, config, execute } = await workspace();
    await folders.step("AGY_CONFIG_READ", () => writeFile(config, content));
    // 실행은 작업 폴더의 설정을 쓰지도 지우지도 않는다(조직 도구는 ACP 세션으로 준다).
    const result = await folders.within(execute(), "PROVIDER_EXECUTE");
    expect(result.stopReason).toBe("completed");
    expect(
      await folders.step("AGY_CONFIG_READ", () => readFile(config, "utf8"))
    ).toBe(content);
    warned.mockClear().mockImplementation(() => {});
    await folders.step(
      "AGY_CONFIG_RUN",
      () => cleanupAntigravityWorkspaces(root),
      { cap: stageTierMs.boot }
    );
    expect(
      await folders.step("AGY_CONFIG_READ", () => readFile(config, "utf8"))
    ).toBe(content);
    // 서버 기록에는 정해진 까닭과 직렬화한 이름만 남고, 스크립트가 쓴 글은 그대로 옮기지 않는다.
    expect(warned.mock.calls.map(([line]) => String(line))).toEqual([
      '[provider] the Antigravity configuration of organization one could not be cleared; unowned files are kept (unmarked "mcp_config.json")',
    ]);
  }
);

it("clears only leftovers carrying our mark at server start", async () => {
  {
    const { root, agents, config } = await workspace();
    const leftover = path.join(agents, ".babojubot-left.tmp");
    const notes = path.join(agents, ".babojubot-notes.tmp");
    await folders.step("AGY_CONFIG_READ", async () => {
      await writeFile(config, ownedLeftover);
      await writeFile(leftover, ownedLeftover);
      await writeFile(notes, "사용자 메모");
    });
    await folders.step(
      "AGY_CONFIG_RUN",
      () => cleanupAntigravityWorkspaces(root),
      { cap: stageTierMs.boot }
    );
    expect(
      await folders.step("AGY_CONFIG_READ", () => readdir(agents))
    ).toEqual([".babojubot-notes.tmp"]);
  }
});

it("keeps the reasons given before the configuration script was stopped, with why it was stopped and the signal that ended it", async () => {
  const { cwd } = await workspace();
  const given = {
    reason: "kept_aside",
    name: ".babojubot-left.tmp",
    keptAs: ".babojubot-left.tmp.kept.removing",
  };
  const faked = {
    cwd,
    script: configScriptFile,
    result: {
      ...stoppedBySignal(),
      stderr: Buffer.from(`${JSON.stringify(given)}\n`),
    },
    ran: [] as string[],
  };
  tree = faked;
  const failed = await folders.rejection(
    folders.acquire(
      () => clearOwnedConfig(cwd),
      "ends by itself",
      "clearing the owned config"
    ),
    "AGY_CONFIG_RUN"
  );
  if (!(failed instanceof ConfigNotCleared))
    throw new Error(`expected ConfigNotCleared, got ${String(failed)}`);
  expect(failed.reasons).toEqual([
    given,
    {
      reason: "incomplete_run",
      name: "",
      code: "stopped: limit, signal SIGKILL",
    },
  ]);
  expect(describeCleanup(failed.reasons)).toBe(
    'kept_aside ".babojubot-left.tmp" as ".babojubot-left.tmp.kept.removing"; the script did not finish (stopped: limit, signal SIGKILL)'
  );
  expect(faked.ran).toEqual([cwd]);
});

// 까닭 줄은 stderr에만 있다.
it.each([
  ["the reasons filled the limit exactly", 64 * 1024, {}, []],
  [
    "the reasons were cut off",
    64 * 1024,
    { stderr: true },
    [{ reason: "truncated_output", name: "" }],
  ],
  ["only the other output was cut off", 0, { stdout: true }, []],
] satisfies [string, number, object, CleanupReason[]][])(
  "says the reasons were cut off only when they were: %s",
  async (_name, bytes, over, cut) => {
    const cwd = await ownedFolder();
    const given: CleanupReason = { reason: "changed", name: "left.json" };
    // 빈 줄은 까닭으로 읽지 않는다.
    const stderr = Buffer.from(
      `${JSON.stringify(given)}\n`.padEnd(bytes, "\n")
    );
    tree = {
      cwd,
      script: configScriptFile,
      result: {
        started: true,
        code: 3,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr,
        excess: { stdout: false, stderr: false, ...over },
      },
      ran: [],
    };
    expect(
      await folders.rejection(
        folders.acquire(
          () => clearOwnedConfig(cwd),
          "ends by itself",
          "clearing the owned config"
        ),
        "AGY_CONFIG_RUN"
      )
    ).toEqual(failureOf(ConfigNotCleared, { reasons: [given, ...cut] }));
  }
);

it("takes a finished cleanup as done even when its output was cut off", async () => {
  const cwd = await ownedFolder();
  tree = {
    cwd,
    script: configScriptFile,
    result: {
      started: true,
      code: 0,
      signal: null,
      stdout: Buffer.alloc(0),
      stderr: Buffer.alloc(64 * 1024),
      excess: { stdout: true, stderr: true },
    },
    ran: [],
  };
  await folders.within(
    folders.acquire(
      () => clearOwnedConfig(cwd),
      "ends by itself",
      "clearing the owned config"
    ),
    "AGY_CONFIG_RUN"
  );
  expect(tree.ran).toEqual([cwd]);
});

// 설정 자리가 일반 파일이 아니면(폴더·링크) 우리 것인지 확인하지 못한 것이라 "표시 없음"과 다른 까닭으로 남긴다.
it("keeps a configuration place that is not a regular file and says so", async () => {
  const { cwd, config } = await workspace();
  await folders.step("AGY_CONFIG_READ", () => mkdir(config));
  const ended = await script(cwd);
  expect(ended.status).toBe(3);
  expect(reasons(ended.stderr)).toEqual([
    { reason: "not_regular", name: "mcp_config.json" },
  ]);
});

// `plan.miss`(정규식)에 맞는 이름을 처음 열 때 한 번 ENOENT로 실패하고 바로 뒤 lstat은 그대로인 파일을 봐, 확인 사이 바뀐 장면이 된다.
// `plan.code`가 있으면 ENOENT 대신 그 코드로 실패하고(읽기 실패), `plan.take`가 있으면 그 실패 전에 그 경로에 새 파일을 둔다.
// `plan.linkFails`가 있으면 hard link 만들기가 모두 그 오류 코드로 실패한다(되돌리기의 예상 밖 실패).
const missOnce = `{
  const fs = process.getBuiltinModule("node:fs");
  const plan = JSON.parse(process.env.PLAN);
  const pattern = new RegExp(plan.miss);
  let missed = false;
  const real = fs.promises.open;
  fs.promises.open = (...args) => {
    if (!missed && pattern.test(String(args[0]))) {
      missed = true;
      if (plan.take) fs.writeFileSync(plan.take, "saved meanwhile");
      const code = plan.code ?? "ENOENT";
      return Promise.reject(Object.assign(new Error(code), { code }));
    }
    return real(...args);
  };
  if (plan.linkFails)
    fs.promises.link = () =>
      Promise.reject(Object.assign(new Error(plan.linkFails), { code: plan.linkFails }));
  process.getBuiltinModule("node:module").syncBuiltinESMExports();
}
`;

// 우리 임시 파일 이름인데 확인하는 사이 바뀌었거나 일반 파일이 아니면 우리 것인지 확인하지 못한 것이다.
// 건너뛰어 정리 성공(0)으로 접지 않고, 지우지 않은 채 그 까닭과 함께 3으로 끝난다.
it("keeps a temporary file that changed while it was checked and says so", async () => {
  const { cwd, agents } = await workspace();
  const temporary = path.join(agents, ".babojubot-left.tmp");
  await folders.step("AGY_CONFIG_READ", () =>
    writeFile(temporary, ownedLeftover)
  );
  const ended = await script(
    cwd,
    { miss: "\\.babojubot-left\\.tmp$" },
    missOnce
  );
  expect(ended.status).toBe(3);
  expect(reasons(ended.stderr)).toEqual([
    { reason: "changed", name: ".babojubot-left.tmp" },
  ]);
  expect(
    await folders.step("AGY_CONFIG_READ", () => readFile(temporary, "utf8"))
  ).toBe(ownedLeftover);
});

it("keeps a temporary file place that is not a regular file and says so", async () => {
  const { cwd, agents } = await workspace();
  await folders.step("AGY_CONFIG_READ", () =>
    mkdir(path.join(agents, ".babojubot-dir.tmp"))
  );
  const ended = await script(cwd);
  expect(ended.status).toBe(3);
  expect(reasons(ended.stderr)).toEqual([
    { reason: "not_regular", name: ".babojubot-dir.tmp" },
  ]);
  expect(await folders.step("AGY_CONFIG_READ", () => readdir(agents))).toEqual([
    ".babojubot-dir.tmp",
  ]);
});

// 옮긴 설정이 다시 확인하는 사이 바뀌었으면 "우리 것 아님"이 아니라 확인하지 못한 것이다.
// 되돌리되 까닭은 "restored"(사용자 설정을 되돌림)가 아니라 changed다.
it("puts the configuration back and says it changed when the moved file changes while it is confirmed", async () => {
  const { cwd, agents, config } = await workspace();
  await folders.step("AGY_CONFIG_READ", () => writeFile(config, ownedLeftover));
  const ended = await script(
    cwd,
    { miss: "\\.mcp_config\\.json\\.[0-9a-f-]+\\.removing$" },
    missOnce
  );
  expect(ended.status).toBe(3);
  expect(reasons(ended.stderr)).toEqual([
    { reason: "changed", name: "mcp_config.json" },
  ]);
  const [configContent, names] = await folders.step(
    "AGY_CONFIG_READ",
    async () => [await readFile(config, "utf8"), await readdir(agents)]
  );
  expect(configContent).toBe(ownedLeftover);
  expect(names).toEqual(["mcp_config.json"]);
});

// 되돌리지 못해 옮긴 이름에 남긴 위치는 사람이 읽을 글이 아니라 정해진 모양(JSON 한 줄)의 까닭에 담아야 서버가 읽는다.
it("names where it kept the configuration when it could neither confirm it nor put it back, up to the server's reading", async () => {
  const { cwd, agents, config } = await workspace();
  await folders.step("AGY_CONFIG_READ", () => writeFile(config, ownedLeftover));
  const ended = await script(
    cwd,
    { miss: "\\.mcp_config\\.json\\.[0-9a-f-]+\\.removing$", take: config },
    missOnce
  );
  expect(ended.status).toBe(3);
  const read = readCleanupReasons(ended.stderr, false);
  expect(read).toEqual([
    {
      reason: "changed",
      name: "mcp_config.json",
      keptAs: expect.stringMatching(
        /^\.mcp_config\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.removing$/
      ),
    },
  ]);
  const keptAs = read[0]!.keptAs!;
  const [kept, configContent] = await folders.step(
    "AGY_CONFIG_READ",
    async () => [
      await readFile(path.join(agents, keptAs), "utf8"),
      await readFile(config, "utf8"),
    ]
  );
  expect(kept).toBe(ownedLeftover);
  expect(configContent).toBe("saved meanwhile");
});

// 확인이 읽기 오류로 던져도 스크립트가 스택을 남기고 죽지 않고, 원인 코드와 남긴 위치를 정해진 까닭 줄로 남겨 3으로 끝난다.
it("names the read failure and where it kept the configuration when confirming it failed, up to the server's reading", async () => {
  const { cwd, agents, config } = await workspace();
  await folders.step("AGY_CONFIG_READ", () => writeFile(config, ownedLeftover));
  const ended = await script(
    cwd,
    {
      miss: "\\.mcp_config\\.json\\.[0-9a-f-]+\\.removing$",
      take: config,
      code: "EIO",
    },
    missOnce
  );
  expect(ended.status).toBe(3);
  const read = readCleanupReasons(ended.stderr, false);
  expect(read).toEqual([
    {
      reason: "not_checkable",
      name: "mcp_config.json",
      code: "EIO",
      keptAs: expect.stringMatching(
        /^\.mcp_config\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.removing$/
      ),
    },
  ]);
  const keptAs = read[0]!.keptAs!;
  const [kept, configContent] = await folders.step(
    "AGY_CONFIG_READ",
    async () => [
      await readFile(path.join(agents, keptAs), "utf8"),
      await readFile(config, "utf8"),
    ]
  );
  expect(kept).toBe(ownedLeftover);
  expect(configContent).toBe("saved meanwhile");
});

it("keeps the confirmation failure and the unexpected put-back failure apart", async () => {
  const { cwd, agents, config } = await workspace();
  await folders.step("AGY_CONFIG_READ", () => writeFile(config, ownedLeftover));
  const ended = await script(
    cwd,
    {
      miss: "\\.mcp_config\\.json\\.[0-9a-f-]+\\.removing$",
      code: "EIO",
      linkFails: "ENOSPC",
    },
    missOnce
  );
  expect(ended.status).toBe(3);
  const read = readCleanupReasons(ended.stderr, false);
  expect(read).toEqual([
    {
      reason: "not_checkable",
      name: "mcp_config.json",
      code: "EIO",
      keptAs: expect.stringMatching(
        /^\.mcp_config\.json\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.removing$/
      ),
      keptCode: "ENOSPC",
    },
  ]);
  expect(
    await folders.step("AGY_CONFIG_READ", () =>
      readFile(path.join(agents, read[0]!.keptAs!), "utf8")
    )
  ).toBe(ownedLeftover);
  expect(describeCleanup(read)).toBe(
    `not_checkable "mcp_config.json" as ${JSON.stringify(read[0]!.keptAs)} because ENOSPC (EIO)`
  );
});

// 설정 파일의 읽기 권한을 빼 스크립트를 죽인다.
// root는 권한을 무시하고, Windows는 chmod가 읽기 전용 표시만 바꿔 스크립트가 죽지 않으므로 건너뛴다.
it.skipIf(process.platform === "win32" || !permissionDenial())(
  "keeps the reasons the cleanup script gave before it died, with how it ended",
  async () => {
    const { cwd, agents, config } = await workspace();
    const temporary = path.join(agents, ".babojubot-left.tmp");
    await folders.step("AGY_CONFIG_READ", async () => {
      await writeFile(temporary, ownedLeftover);
      await writeFile(config, ownedLeftover);
      await chmod(config, 0o000);
    });
    const ended = await script(
      cwd,
      {
        miss: "\\.babojubot-left\\.tmp\\.[0-9a-f-]+\\.removing$",
        take: temporary,
      },
      missOnce
    );
    expect(ended.status).toBe(1);
    const early = readCleanupReasons(ended.stderr, false);
    const keptAs = early[0]?.keptAs;
    if (keptAs === undefined)
      throw new Error("the cleanup script did not name the kept file");
    expect(
      await folders.step("AGY_CONFIG_READ", () =>
        readFile(path.join(agents, keptAs), "utf8")
      )
    ).toBe(ownedLeftover);
    const faked = {
      cwd,
      script: configScriptFile,
      result: {
        started: true,
        code: 1,
        signal: null,
        stdout: Buffer.alloc(0),
        stderr: Buffer.from(ended.stderr),
        excess: { stdout: false, stderr: false },
      },
      ran: [] as string[],
    };
    tree = faked;
    const failed = await folders.rejection(
      folders.acquire(
        () => clearOwnedConfig(cwd),
        "ends by itself",
        "clearing the owned config"
      ),
      "AGY_CONFIG_RUN"
    );
    if (!(failed instanceof ConfigNotCleared))
      throw new Error(`expected ConfigNotCleared, got ${String(failed)}`);
    expect(failed.reasons).toEqual([
      {
        reason: "changed",
        name: ".babojubot-left.tmp",
        keptAs: expect.stringMatching(
          /^\.\.babojubot-left\.tmp\.[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.removing$/
        ),
      },
      { reason: "unreadable_output", name: "" },
      { reason: "incomplete_run", name: "", code: "exit 1" },
    ]);
    expect(faked.ran).toEqual([cwd]);
  }
);
