import {
  chmod,
  lstat,
  mkdir,
  readFile,
  readlink,
  realpath,
  stat,
  symlink,
  writeFile,
} from "node:fs/promises";
import path from "node:path";
import {
  hasErrorCode,
  type ProviderConnection,
  type RunRequest,
} from "@babojubot/contracts";
import { describe, expect, it, vi } from "vitest";
import {
  drivenTestFolders,
  ownedSpy,
  testFolders,
} from "@babojubot/process/testing";
import { createAntigravityProvider as unownedAntigravityProvider } from "./antigravity.ts";
import { createClaudeProvider as unownedClaudeProvider } from "./claude.ts";
import { createCodexProvider as unownedCodexProvider } from "./codex.ts";
import type { ContainerSettings } from "./container.ts";
import { createOpenCodeProvider as unownedOpenCodeProvider } from "./opencode.ts";
import {
  insideFolder,
  permissionDenial,
  realPlace,
} from "@babojubot/process/test-support";
import {
  required,
  attachedRelayHub,
  request,
  antigravityCallLimits,
  claudeCallLimits,
  codexCallLimits,
  openCodeCallLimits,
  containerCallLimits,
} from "./test-support.ts";
import {
  providerOwnership,
  type CallLimits,
  type OwnedProvider,
} from "./test-folders.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 조직 폴더 시험 폴더가 만들어지기까지. */
    ORGANIZATION_FOLDERS_FOLDER: Record<string, never>;
    /** 조직 폴더 시험의 파일 읽기·쓰기·경로 확인과 dump 읽기. */
    ORGANIZATION_FOLDERS_IO: Record<string, never>;
  }
}

/**
 * 로그인 자리(`at`)의 폴더에서 제품이 자리 파일 말고 읽는 것은 지우려고 옮겨 둔 그 파일뿐이라, 그 폴더의 다른 파일 읽기를 실패시킨다.
 * 제품은 그 폴더를 handle을 거친 경로(`/proc/self/fd/<n>/…`)로 다루므로 읽는 파일의 폴더를 실제 경로로 바꿔 본다.
 * `failedAt`은 실패가 그 자리에서 실제로 났는지 시험이 보는 기록이다.
 */
let reading: { at: string; code: string; failedAt: string[] } | undefined;
vi.mock("./regular-file.ts", async (importOriginal) => {
  const real = await importOriginal<typeof import("./regular-file.ts")>();
  return {
    ...real,
    readRegularFile: async (file: string) => {
      // 결함은 불린 순간(첫 await 전) 읽는다.
      if (reading && insideFolder(path.dirname(reading.at), file)) {
        const spelled = realPlace(file);
        if (
          path.dirname(spelled) === path.dirname(reading.at) &&
          spelled !== reading.at
        ) {
          reading.failedAt.push(spelled);
          throw Object.assign(new Error(`${reading.code}: cannot read`), {
            code: reading.code,
          });
        }
      }
      return real.readRegularFile(file);
    },
  };
});

// 한 조직이 써 둔 설정을 다른 조직의 프로그램이 읽어 그 조직의 실행 시도 토큰을 내보내지 못하게 조직마다 제품 폴더를 따로 쓴다.

const folders = testFolders({ tier: "process" });
const providers = providerOwnership(folders);
const claudeLimits = claudeCallLimits;
const codexLimits = codexCallLimits;
const openCodeLimits = openCodeCallLimits;
const antigravityLimits = antigravityCallLimits;
const containerClaudeLimits = containerCallLimits(claudeLimits);
const containerCodexLimits = containerCallLimits(codexLimits);
const containerOpenCodeLimits = containerCallLimits(openCodeLimits);
const containerAntigravityLimits = containerCallLimits(antigravityLimits);
const createClaudeProvider = providers.owning(
  unownedClaudeProvider,
  claudeLimits
);
const createCodexProvider = providers.owning(unownedCodexProvider, codexLimits);
const createOpenCodeProvider = providers.owning(
  unownedOpenCodeProvider,
  openCodeLimits
);
const createAntigravityProvider = providers.owning(
  unownedAntigravityProvider,
  antigravityLimits
);
const fixture = (name: string) => path.resolve("test-fixtures", name);
const control = () => ({
  signal: new AbortController().signal,
  emit: async () => {},
});
type Create = (options: {
  dataDir: string;
  command?: readonly [string, ...string[]];
  container?: ContainerSettings;
}) => OwnedProvider<ProviderConnection>;
type Source = (options: Parameters<Create>[0]) => ProviderConnection;
const connections: [
  string,
  Create,
  Source,
  string,
  string,
  CallLimits,
  CallLimits,
][] = [
  [
    "Claude",
    createClaudeProvider,
    unownedClaudeProvider,
    "claude",
    "CLAUDE_CONFIG_DIR",
    claudeLimits,
    containerClaudeLimits,
  ],
  [
    "Codex",
    createCodexProvider,
    unownedCodexProvider,
    "codex",
    "CODEX_HOME",
    codexLimits,
    containerCodexLimits,
  ],
  [
    "OpenCode",
    createOpenCodeProvider,
    unownedOpenCodeProvider,
    "opencode",
    "XDG_DATA_HOME",
    openCodeLimits,
    containerOpenCodeLimits,
  ],
  [
    "Antigravity",
    createAntigravityProvider,
    unownedAntigravityProvider,
    "antigravity",
    "XDG_CONFIG_HOME",
    antigravityLimits,
    containerAntigravityLimits,
  ],
];

async function setup() {
  // 임시 폴더가 링크 뒤에 있으면(macOS /var → /private/var) 그 실제 경로로 둔다. 링크 뒤 데이터 폴더는 container-mounts 시험이 본다.
  const created = await folders.within(
    folders.make("babojubot-org-folders-"),
    "ORGANIZATION_FOLDERS_FOLDER"
  );
  const root = await folders.step("ORGANIZATION_FOLDERS_IO", () =>
    realpath(created)
  );
  const dump = path.join(root, "env.jsonl");
  // 받은 환경을 한 줄로 남기고 끝나는 프로그램이라 프로바이더 실행은 실패하지만 어느 폴더로 띄웠는지는 남는다.
  // `node -e`이면 프로바이더가 붙이는 `--print` 같은 인자를 node가 자기 옵션으로 읽으므로 스크립트 파일로 둔다.
  const script = path.join(root, "dump-env.cjs");
  const state = path.join(root, "docker-state");
  await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
    await writeFile(
      script,
      `require("node:fs").appendFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env) + "\\n");`
    );
    await mkdir(state);
  });
  const dumper: [string, ...string[]] = [process.execPath, script];
  const container: ContainerSettings = {
    docker: [
      process.execPath,
      fixture("fake-docker.mjs"),
      state,
      JSON.stringify({
        claude: dumper,
        codex: dumper,
        opencode: dumper,
        agy: dumper,
      }),
    ],
    image: "babojubot-runner-test",
    owner: "owner-test",
    relay: attachedRelayHub(folders),
  };
  const requestFor = async (
    organizationId: string,
    execution?: "container"
  ): Promise<RunRequest> => {
    const input = request();
    input.identity.organizationId = organizationId;
    input.context.organization.id = organizationId;
    const shared = path.join(root, "organizations", organizationId, "shared");
    await folders.step("ORGANIZATION_FOLDERS_IO", () =>
      mkdir(shared, { recursive: true })
    );
    return {
      ...input,
      ...(execution ? { execution } : {}),
      workspace: { cwd: shared, organization: shared },
    };
  };
  const dumps = async (): Promise<NodeJS.ProcessEnv[]> =>
    folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      try {
        return (await readFile(dump, "utf8"))
          .trim()
          .split("\n")
          .filter(Boolean)
          .map((line) => JSON.parse(line) as NodeJS.ProcessEnv);
      } catch (error) {
        if (hasErrorCode("ENOENT")(error)) return [];
        throw error;
      }
    });
  const runMounts = async () =>
    folders.step("ORGANIZATION_FOLDERS_IO", async () =>
      (await readFile(path.join(state, "calls.jsonl"), "utf8"))
        .trim()
        .split("\n")
        .map((line) => JSON.parse(line) as { args: string[] })
        .filter((call) => call.args.includes("run"))
        .map((call) =>
          call.args.flatMap((arg, i) =>
            arg === "--mount" ? [call.args[i + 1]!] : []
          )
        )
    );
  return { root, dumper, container, requestFor, dumps, runMounts };
}

const inside = (folder: string, file: string | undefined) => {
  if (!file) return false;
  const relative = path.relative(folder, file);
  return (
    relative === "" ||
    (!relative.startsWith("..") && !path.isAbsolute(relative))
  );
};

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행). 중계의 파일 소켓·폴더 자리 확인은 Linux·macOS에서 본다.
const noIsolation = process.platform === "win32";

async function missingAt(read: () => Promise<unknown>) {
  return read().then(
    () => undefined,
    (error: NodeJS.ErrnoException) => ({
      code: error.code,
      path: error.path,
      syscall: error.syscall,
    })
  );
}

describe.each(connections)(
  "%s",
  (_name, create, source, id, configVariable, limits, containerLimits) => {
    const legacyContainer = (
      legacy: ReturnType<typeof drivenTestFolders>,
      options: Parameters<Create>[0]
    ) => providerOwnership(legacy).owning(source, containerLimits)(options);
    const legacyHost = (
      legacy: ReturnType<typeof drivenTestFolders>,
      options: Parameters<Create>[0]
    ) => providerOwnership(legacy).owning(source, limits)(options);
    it("runs each organization with its own product folder of the connection on this machine", async () => {
      const env = await setup();
      const provider = create({ dataDir: env.root, command: env.dumper });
      const a = crypto.randomUUID(),
        b = crypto.randomUUID();
      await folders.within(
        provider.adapter.execute(await env.requestFor(a), control()),
        "PROVIDER_EXECUTE"
      );
      await folders.within(
        provider.adapter.execute(await env.requestFor(b), control()),
        "PROVIDER_EXECUTE"
      );
      const connection = path.join(env.root, "providers", id);
      const [first, second] = (await env.dumps()).slice(-2);
      const homeA = path.join(connection, "organizations", a);
      const homeB = path.join(connection, "organizations", b);
      expect(first?.HOME).toBe(homeA);
      expect(inside(homeA, first?.[configVariable])).toBe(true);
      expect(second?.HOME).toBe(homeB);
      expect(inside(homeB, second?.[configVariable])).toBe(true);
      // 프로세스 기록은 에이전트가 고칠 수 있는 조직 폴더가 아니라 연결 폴더에 둔다.
      const processes = await folders.step("ORGANIZATION_FOLDERS_IO", () =>
        stat(path.join(connection, "processes"))
      );
      expect(processes.isDirectory()).toBe(true);
      const missing = await folders.step("ORGANIZATION_FOLDERS_IO", () =>
        missingAt(() => stat(path.join(homeA, "processes")))
      );
      expect(missing).toEqual({
        code: "ENOENT",
        path: path.join(homeA, "processes"),
        syscall: "stat",
      });
    });

    it.skipIf(noIsolation)(
      "puts only that organization's product folder into its container, never the connection folder",
      async () => {
        const env = await setup();
        // 이 장면은 컨테이너 지우기 상한이 정리 상한에 닿아 옛 소유자로 남긴다(CLEANUP_OVER_LIMIT).
        const legacy = drivenTestFolders();
        const provider = legacyContainer(legacy, {
          dataDir: env.root,
          command: env.dumper,
          container: env.container,
        });
        const a = crypto.randomUUID(),
          b = crypto.randomUUID();
        await legacy.within(
          provider.adapter.execute(
            await env.requestFor(a, "container"),
            control()
          ),
          containerLimits.execute,
          "the run did not end"
        );
        await legacy.within(
          provider.adapter.execute(
            await env.requestFor(b, "container"),
            control()
          ),
          containerLimits.execute,
          "the run did not end"
        );
        const connection = path.join(env.root, "providers", id);
        const [mountsA, mountsB] = await env.runMounts();
        const product = (mounts: string[] | undefined) =>
          (mounts ?? [])
            .map((mount) => /source=([^,]+)/.exec(mount)![1]!)
            .filter((source) => inside(connection, source));
        const homeA = path.join(connection, "organizations", a);
        const homeB = path.join(connection, "organizations", b);
        // 연결의 로그인 원본 폴더는 어느 프로바이더도 넣지 않는다. 모델 인증은 컨테이너 밖의 인증 중계가 붙인다.
        expect(product(mountsA)).toEqual([homeA]);
        expect(product(mountsB)).toEqual([homeB]);
        expect(mountsA).toContain(`type=bind,source=${homeA},target=${homeA}`);
        const [first] = await env.dumps();
        expect(first?.HOME).toBe(homeA);
      }
    );

    it.skipIf(noIsolation)(
      "passes the variables named for the connection to its program on this machine but never into a container",
      async () => {
        folders.own(async () => {
          vi.unstubAllEnvs();
        }, "restoring the stubbed variables");
        const env = await setup();
        // 컨테이너 실행이 정리 상한에 닿아 옛 소유자로 남긴다(CLEANUP_OVER_LIMIT).
        const legacy = drivenTestFolders();
        const setting = `BABOJUBOT_${id.toUpperCase()}_PASS_ENV`;
        // 사용자가 그 연결에 적어 둔 다른 로그인(API 키·클라우드 키 같은 것). 컨테이너 전체가 장악돼도 나가면 안 된다.
        vi.stubEnv("ORG_FOLDERS_NAMED_SECRET", "named-secret");
        vi.stubEnv(setting, "ORG_FOLDERS_NAMED_SECRET");
        const a = crypto.randomUUID(),
          b = crypto.randomUUID();
        await legacy.within(
          legacyHost(legacy, {
            dataDir: env.root,
            command: env.dumper,
          }).adapter.execute(await env.requestFor(a), control()),
          limits.execute,
          "the run did not end"
        );
        await legacy.within(
          legacyContainer(legacy, {
            dataDir: env.root,
            command: env.dumper,
            container: env.container,
          }).adapter.execute(await env.requestFor(b, "container"), control()),
          containerLimits.execute,
          "the run did not end"
        );
        const connection = path.join(env.root, "providers", id);
        const dumped = await env.dumps();
        const onHost = dumped.filter(
          (one) => one.HOME === path.join(connection, "organizations", a)
        );
        const inContainer = dumped.filter(
          (one) => one.HOME === path.join(connection, "organizations", b)
        );
        expect(onHost.length).toBeGreaterThan(0);
        expect(inContainer.length).toBeGreaterThan(0);
        for (const one of onHost)
          expect(one.ORG_FOLDERS_NAMED_SECRET).toBe("named-secret");
        for (const one of inContainer)
          expect(one).not.toHaveProperty("ORG_FOLDERS_NAMED_SECRET");
      }
    );

    it("keeps readiness on the connection folder that no container sees", async () => {
      const env = await setup();
      const provider = create({ dataDir: env.root, command: env.dumper });
      await folders.within(
        provider.adapter.checkReadiness(new AbortController().signal),
        "PROVIDER_EXECUTE"
      );
      const connection = path.join(env.root, "providers", id);
      const dumped = await env.dumps();
      expect(dumped.length).toBeGreaterThan(0);
      for (const one of dumped) expect(one.HOME).toBe(connection);
    });
  }
);

describe("Claude", () => {
  it("compacts a session in its organization's product folder", async () => {
    const env = await setup();
    const provider = createClaudeProvider({
      dataDir: env.root,
      command: env.dumper,
    });
    const organizationId = crypto.randomUUID();
    await folders.within(
      required(provider.adapter, "precompact")(
        {
          session: {
            id: "session-one",
            launch: { instructions: "saved", cwd: env.root, model: null },
          },
          access: request().access,
          organizationId,
        },
        new AbortController().signal
      ),
      "PROVIDER_EXECUTE"
    );
    const home = path.join(
      env.root,
      "providers/claude/organizations",
      organizationId
    );
    const [dumped] = await env.dumps();
    expect(dumped?.HOME).toBe(home);
    expect(dumped?.CLAUDE_CONFIG_DIR).toBe(path.join(home, "config"));
  });

  it("gives every organization the connection's one login", async () => {
    const env = await setup();
    await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      await mkdir(path.join(env.root, "providers/claude"), { recursive: true });
      await writeFile(
        path.join(env.root, "providers/claude/setup-token"),
        "synthetic-login"
      );
    });
    const provider = createClaudeProvider({
      dataDir: env.root,
      command: env.dumper,
    });
    await folders.within(
      provider.adapter.execute(
        await env.requestFor(crypto.randomUUID()),
        control()
      ),
      "PROVIDER_EXECUTE"
    );
    const [dumped] = await env.dumps();
    expect(dumped?.CLAUDE_CODE_OAUTH_TOKEN).toBe("synthetic-login");
  });
});

describe("Codex", () => {
  it("links every organization's login file to the connection's one login and moves an older login there", async () => {
    const env = await setup();
    const connection = path.join(env.root, "providers/codex");
    await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      await mkdir(connection, { recursive: true });
      await writeFile(path.join(connection, "auth.json"), '{"synthetic":1}');
    });
    const provider = createCodexProvider({
      dataDir: env.root,
      command: env.dumper,
    });
    const organizationId = crypto.randomUUID();
    await folders.within(
      provider.adapter.execute(await env.requestFor(organizationId), control()),
      "PROVIDER_EXECUTE"
    );
    const original = path.join(connection, "login", "auth.json");
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", () =>
        readFile(original, "utf8")
      )
    ).toBe('{"synthetic":1}');
    // 로그인 명령·준비 확인은 연결 폴더로 돌므로 그 자리도 원본을 가리킨다.
    const connectionLink = path.join(connection, "auth.json");
    const [connectionIsLink, connectionTarget] = await folders.step(
      "ORGANIZATION_FOLDERS_IO",
      async () => [
        (await lstat(connectionLink)).isSymbolicLink(),
        await readlink(connectionLink),
      ]
    );
    expect(connectionIsLink).toBe(true);
    expect(connectionTarget).toBe(original);
    const linked = path.join(
      connection,
      "organizations",
      organizationId,
      "auth.json"
    );
    const [linkedIsLink, linkedTarget, linkedContent] = await folders.step(
      "ORGANIZATION_FOLDERS_IO",
      async () => [
        (await lstat(linked)).isSymbolicLink(),
        await readlink(linked),
        await readFile(linked, "utf8"),
      ]
    );
    expect(linkedIsLink).toBe(true);
    expect(linkedTarget).toBe(original);
    expect(linkedContent).toBe('{"synthetic":1}');
  });

  it("drops a link that a container left in place of the shared login, before this machine's Codex can write through it", async () => {
    const env = await setup();
    const connection = path.join(env.root, "providers/codex");
    // 로그인 전용 폴더는 모든 조직 컨테이너에 쓰기로 들어간다. 에이전트가 원본 자리를 이 컴퓨터의 다른 파일을 가리키는 링크로 바꿔 둔 장면이다.
    // 남겨 두면 이 컴퓨터에서 도는 Codex(준비 확인·모델 목록)가 로그인을 갱신할 때 링크를 따라 그 파일을 덮어쓴다.
    const victim = path.join(env.root, "outside-file");
    const original = path.join(connection, "login", "auth.json");
    await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      await writeFile(victim, "keep me");
      await mkdir(path.join(connection, "login"), { recursive: true });
      await symlink(victim, original);
    });
    const provider = createCodexProvider({
      dataDir: env.root,
      command: env.dumper,
    });
    await folders.within(
      provider.adapter.checkReadiness(new AbortController().signal),
      "PROVIDER_EXECUTE"
    );
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", () =>
        missingAt(() => lstat(original))
      )
    ).toEqual({ code: "ENOENT", path: original, syscall: "lstat" });
    await folders.step("ORGANIZATION_FOLDERS_IO", () =>
      symlink(victim, original)
    );
    await folders.within(
      provider.adapter.execute(
        await env.requestFor(crypto.randomUUID()),
        control()
      ),
      "PROVIDER_EXECUTE"
    );
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", () =>
        missingAt(() => lstat(original))
      )
    ).toEqual({ code: "ENOENT", path: original, syscall: "lstat" });
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", () =>
        readFile(victim, "utf8")
      )
    ).toBe("keep me");
  });
});

describe("OpenCode", () => {
  const login = {
    id: "cred_one",
    integrationID: "opencode-go",
    label: "Go",
    active: true,
    value: { type: "key", key: "synthetic-key" },
  };
  it("copies the connection's login into an organization's product folder that has none, but not its sessions", async () => {
    const env = await setup();
    const connection = path.join(env.root, "providers/opencode");
    const organizationId = crypto.randomUUID();
    const data = path.join(connection, "organizations", organizationId, "data");
    await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      await mkdir(path.join(connection, "data"), { recursive: true });
      await writeFile(
        path.join(connection, "data", "synthetic-credentials.json"),
        JSON.stringify([login])
      );
      await writeFile(path.join(connection, "data", "ses_old.note"), "old");
    });
    const provider = createOpenCodeProvider({
      dataDir: env.root,
      command: [process.execPath, fixture("opencode-simulator.mjs")],
    });
    const result = await folders.within(
      provider.adapter.execute(await env.requestFor(organizationId), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", async () =>
        JSON.parse(
          await readFile(path.join(data, "synthetic-credentials.json"), "utf8")
        )
      )
    ).toEqual([login]);
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", () =>
        missingAt(() => stat(path.join(data, "ses_old.note")))
      )
    ).toEqual({
      code: "ENOENT",
      path: path.join(data, "ses_old.note"),
      syscall: "stat",
    });
  });

  it("leaves an organization's own login as it is", async () => {
    const env = await setup();
    const connection = path.join(env.root, "providers/opencode");
    const organizationId = crypto.randomUUID();
    const data = path.join(connection, "organizations", organizationId, "data");
    const own = {
      ...login,
      id: "cred_own",
      value: { type: "key", key: "own" },
    };
    await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      await mkdir(path.join(connection, "data"), { recursive: true });
      await mkdir(data, { recursive: true });
      await writeFile(
        path.join(connection, "data", "synthetic-credentials.json"),
        JSON.stringify([login])
      );
      await writeFile(
        path.join(data, "synthetic-credentials.json"),
        JSON.stringify([own])
      );
    });
    const provider = createOpenCodeProvider({
      dataDir: env.root,
      command: [process.execPath, fixture("opencode-simulator.mjs")],
    });
    const result = await folders.within(
      provider.adapter.execute(await env.requestFor(organizationId), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", async () =>
        JSON.parse(
          await readFile(path.join(data, "synthetic-credentials.json"), "utf8")
        )
      )
    ).toEqual([own]);
  });

  it.skipIf(noIsolation)(
    "still runs in a container when the connection's login cannot be read on this machine",
    async () => {
      const env = await setup();
      // 컨테이너 안 프로그램은 있지만 이 컴퓨터에는 그 프로그램이 없다. 로그인 옮기기는 건너뛰고 실행은 그대로 한다(무료 모델은 로그인 없이 돈다).
      env.container.docker = [
        env.container.docker[0],
        ...env.container.docker.slice(1, 3),
        JSON.stringify({
          opencode: [process.execPath, fixture("opencode-simulator.mjs")],
        }),
      ];
      // 컨테이너 실행이 정리 상한에 닿아 옛 소유자로 남긴다(CLEANUP_OVER_LIMIT).
      const legacy = drivenTestFolders();
      const provider = providerOwnership(legacy).owning(
        unownedOpenCodeProvider,
        containerOpenCodeLimits
      )({
        dataDir: env.root,
        command: [path.join(env.root, "missing-opencode")],
        container: env.container,
      });
      const result = await legacy.within(
        provider.adapter.execute(
          await env.requestFor(crypto.randomUUID(), "container"),
          control()
        ),
        containerOpenCodeLimits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("completed");
    }
  );
});

describe("Antigravity", () => {
  // 키링이 없는 컴퓨터·컨테이너에서 agy(1.5.3 실측)는 HOME의 이 파일로 로그인한다.
  const tokenAt = (home: string) =>
    path.join(home, ".gemini", "antigravity-cli", "antigravity-oauth-token");
  const simulator = (root: string) =>
    createAntigravityProvider({
      dataDir: root,
      command: [process.execPath, fixture("antigravity-simulator.mjs")],
    });

  it("links every organization's login file to the connection's one login and moves an older login there", async () => {
    const env = await setup();
    const connection = path.join(env.root, "providers/antigravity");
    // `pnpm provider:login antigravity`가 연결 폴더에 남긴 로그인.
    await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      await mkdir(path.dirname(tokenAt(connection)), { recursive: true });
      await writeFile(tokenAt(connection), '{"synthetic":1}');
    });
    const organizationId = crypto.randomUUID();
    const result = await folders.within(
      simulator(env.root).adapter.execute(
        await env.requestFor(organizationId),
        control()
      ),
      "PROVIDER_EXECUTE"
    );
    // 이 시험의 도구 주소는 닿지 않아 실행은 실패하지만, 로그인은 보여야 한다.
    expect(result.errorCode).toBeUndefined();
    const original = path.join(connection, "login", "antigravity-oauth-token");
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", () =>
        readFile(original, "utf8")
      )
    ).toBe('{"synthetic":1}');
    // 로그인 명령·준비 확인은 연결 폴더로 돌므로 그 자리도 원본을 가리킨다.
    const [connectionIsLink, connectionTarget] = await folders.step(
      "ORGANIZATION_FOLDERS_IO",
      async () => [
        (await lstat(tokenAt(connection))).isSymbolicLink(),
        await readlink(tokenAt(connection)),
      ]
    );
    expect(connectionIsLink).toBe(true);
    expect(connectionTarget).toBe(original);
    const linked = tokenAt(
      path.join(connection, "organizations", organizationId)
    );
    const [linkedIsLink, linkedTarget] = await folders.step(
      "ORGANIZATION_FOLDERS_IO",
      async () => [
        (await lstat(linked)).isSymbolicLink(),
        await readlink(linked),
      ]
    );
    expect(linkedIsLink).toBe(true);
    expect(linkedTarget).toBe(original);
  });

  it("lets the next organization use a login that another organization's run refreshed", async () => {
    const env = await setup();
    const connection = path.join(env.root, "providers/antigravity");
    await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      await mkdir(path.dirname(tokenAt(connection)), { recursive: true });
      await writeFile(tokenAt(connection), '{"expired":true}');
    });
    const provider = simulator(env.root);
    const a = crypto.randomUUID(),
      b = crypto.randomUUID();
    await folders.within(
      provider.adapter.execute(await env.requestFor(a), control()),
      "PROVIDER_EXECUTE"
    );
    const original = path.join(connection, "login", "antigravity-oauth-token");
    // 갱신은 링크를 따라 원본 자리에 쓰인다. 원본이 낡지 않는다.
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", async () =>
        JSON.parse(await readFile(original, "utf8"))
      )
    ).toEqual({
      expired: false,
      refreshed: 1,
    });
    const result = await folders.within(
      provider.adapter.execute(await env.requestFor(b), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.errorCode).toBeUndefined();
    // 다음 조직은 갱신된 로그인을 읽으므로 다시 갱신하지 않는다.
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", async () =>
        JSON.parse(await readFile(original, "utf8"))
      )
    ).toEqual({
      expired: false,
      refreshed: 1,
    });
    for (const home of [
      connection,
      path.join(connection, "organizations", a),
    ]) {
      expect(
        await folders.step("ORGANIZATION_FOLDERS_IO", async () =>
          (await lstat(tokenAt(home))).isSymbolicLink()
        )
      ).toBe(true);
    }
  });

  // 격리를 끈 실행은 조직 자리의 자리 표시를 확인해 지운다.
  // 옮긴 자리 표시를 다시 읽지 못해(EIO) 확인이 실패하면 실행은 실패하고, 기록에는 감싼 오류의 이름이 아니라 원인 코드가 남는다.
  it("leaves the code of a failed stand-in confirmation in the run's record", async () => {
    const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    const env = await setup();
    const organizationId = crypto.randomUUID();
    const place = tokenAt(
      path.join(env.root, "providers/antigravity/organizations", organizationId)
    );
    // 격리 실행이 조직 자리에 두는 자리 표시(권한이 빈 가짜 로그인).
    await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      await mkdir(path.dirname(place), { recursive: true });
      await writeFile(
        place,
        JSON.stringify({
          token: {
            access_token: "",
            token_type: "Bearer",
            expiry: "2099-01-01T00:00:00Z",
          },
          auth_method: "consumer",
        })
      );
    });
    const failing = {
      at: place,
      code: "EIO",
      failedAt: [] as string[],
    };
    folders.own(async () => {
      reading = undefined;
    }, "restoring the reading fault");
    reading = failing;
    warned.mockClear().mockImplementation(() => {});
    const result = await folders.within(
      simulator(env.root).adapter.execute(
        await env.requestFor(organizationId),
        control()
      ),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("failed");
    expect(warned.mock.calls.map(([line]) => String(line))).toEqual([
      "[provider] the Antigravity run failed (EIO)",
    ]);
    const failedAt = [...new Set(failing.failedAt)];
    expect(failedAt.map(path.dirname)).toEqual([path.dirname(place)]);
    expect(failedAt).not.toContain(place);
  });

  it("reports a run without the connection's login as needing one", async () => {
    const env = await setup();
    // 실제 프로그램은 로그인이 없으면 결과를 내지 않고 오류 문구만 남긴 채 끝난다.
    const result = await folders.within(
      simulator(env.root).adapter.execute(
        await env.requestFor(crypto.randomUUID()),
        control()
      ),
      "PROVIDER_EXECUTE"
    );
    expect(result).toEqual({
      stopReason: "failed",
      error: "프로바이더를 실행하지 못했습니다.",
      errorCode: "login_required",
      summary: null,
      usage: null,
      nextSession: null,
    });
  });

  it("judges readiness by the login that organization runs read", async () => {
    const env = await setup();
    const provider = simulator(env.root);
    const signal = new AbortController().signal;
    expect(
      await folders.within(
        provider.adapter.checkReadiness(signal),
        "PROVIDER_EXECUTE"
      )
    ).toEqual({
      status: "not_ready",
      reason: "product_login_missing",
    });
    const connection = path.join(env.root, "providers/antigravity");
    const original = path.join(connection, "login", "antigravity-oauth-token");
    await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
      await mkdir(path.dirname(original), { recursive: true });
      await writeFile(original, '{"synthetic":1}');
    });
    expect(
      await folders.within(
        provider.adapter.checkReadiness(signal),
        "PROVIDER_EXECUTE"
      )
    ).toEqual({
      status: "ready",
      reason: null,
    });
    expect(
      await folders.step("ORGANIZATION_FOLDERS_IO", () =>
        readlink(tokenAt(connection))
      )
    ).toBe(original);
  });

  it.skipIf(!permissionDenial())(
    "is not ready when the connection's login cannot be rewritten",
    async () => {
      const env = await setup();
      const connection = path.join(env.root, "providers/antigravity");
      const original = path.join(
        connection,
        "login",
        "antigravity-oauth-token"
      );
      await folders.step("ORGANIZATION_FOLDERS_IO", async () => {
        await mkdir(path.dirname(original), { recursive: true });
        await writeFile(original, '{"synthetic":1}');
        // 갱신한 로그인을 원본에 다시 쓰지 못하면 조직 실행이 낡은 로그인을 읽는다.
        await chmod(original, 0o400);
      });
      expect(
        await folders.within(
          simulator(env.root).adapter.checkReadiness(
            new AbortController().signal
          ),
          "PROVIDER_EXECUTE"
        )
      ).toEqual({ status: "not_ready", reason: "check_failed" });
    }
  );
});
