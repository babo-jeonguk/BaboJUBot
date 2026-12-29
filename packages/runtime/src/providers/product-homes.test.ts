import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import {
  hasErrorCode,
  orIfMissing,
  type Execution,
  type ProviderConnection,
  type RunRequest,
} from "@babojubot/contracts";
import { createLateWork, folderHolds } from "@babojubot/process";
import { acquireListener } from "@babojubot/process/test-cleanup";
import { needs, testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { environmentSchema, jsonLines } from "../testing.ts";
import { createAntigravityProvider } from "./antigravity.ts";
import { createClaudeProvider } from "./claude.ts";
import { createCodexProvider } from "./codex.ts";
import type { ContainerSettings } from "./container.ts";
import { fixtureFile, runtimeFakes } from "./fake-programs-support.ts";
import { createOpenCodeProvider } from "./opencode.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";
import { providerOwnership, type CallLimits } from "./test-folders.ts";
import {
  antigravityCallLimits,
  claudeCallLimits,
  codexCallLimits,
  containerCallLimits,
  openCodeCallLimits,
  request,
} from "./test-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 제품 홈 시험의 폴더가 만들어지기까지. */
    PRODUCT_HOMES_FOLDER: Record<string, never>;
    /** 제품 홈 시험의 파일 읽기·쓰기. */
    PRODUCT_HOMES_IO: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const relayHub = sharedRelayHub(folders);
const providers = providerOwnership(folders);
const io = <T>(work: () => Promise<T>) =>
  folders.step("PRODUCT_HOMES_IO", work);

const secret = "synthetic-connection-secret";
const later = () => new Date(Date.now() + 3_600_000).toISOString();
const openCodeLogins = JSON.stringify([
  {
    id: "cred_one",
    integrationID: "opencode-go",
    label: "Go",
    active: true,
    value: { type: "key", key: secret },
  },
]);

type Options = {
  dataDir: string;
  command: readonly [string, ...string[]];
  container: ContainerSettings;
};
type Connection = {
  id: string;
  create: (options: Options) => ProviderConnection;
  limits: CallLimits;
  /** 이미지 안에서의 프로그램 이름. */
  program: string;
  /** `test-fixtures`의 가짜 프로그램과 그 인자. */
  fake: string;
  args?: string[];
  /** 연결의 로그인 원본(합성 값)의 자리와 내용. */
  login: { at: string; contents: () => string };
  /** 이 컴퓨터의 실행이 받은 로그인. */
  received: (home: string, env: NodeJS.ProcessEnv) => Promise<string>;
};
const connections: Connection[] = [
  {
    id: "claude",
    create: createClaudeProvider,
    limits: claudeCallLimits,
    program: "claude",
    fake: "replay.mjs",
    args: [fixtureFile("claude-finish.synthetic.json")],
    login: { at: "setup-token", contents: () => secret },
    received: async (_home, env) => env.CLAUDE_CODE_OAUTH_TOKEN ?? "",
  },
  {
    id: "codex",
    create: createCodexProvider,
    limits: codexCallLimits,
    program: "codex",
    fake: "replay.mjs",
    args: [fixtureFile("codex-finish.synthetic.json")],
    login: {
      at: "login/auth.json",
      contents: () =>
        JSON.stringify({
          tokens: { access_token: secret, account_id: "synthetic-account" },
          last_refresh: new Date().toISOString(),
        }),
    },
    received: (home) => readFile(path.join(home, "auth.json"), "utf8"),
  },
  {
    id: "opencode",
    create: createOpenCodeProvider,
    limits: openCodeCallLimits,
    program: "opencode",
    fake: "opencode-simulator.mjs",
    login: {
      at: "data/synthetic-credentials.json",
      contents: () => openCodeLogins,
    },
    received: (home) =>
      readFile(path.join(home, "data/synthetic-credentials.json"), "utf8"),
  },
  {
    id: "antigravity",
    create: createAntigravityProvider,
    limits: antigravityCallLimits,
    program: "agy",
    fake: "antigravity-simulator.mjs",
    login: {
      at: "login/antigravity-oauth-token",
      contents: () =>
        JSON.stringify({
          token: { access_token: secret, expiry: later() },
          auth_method: "consumer",
        }),
    },
    received: (home) =>
      readFile(
        path.join(home, ".gemini/antigravity-cli/antigravity-oauth-token"),
        "utf8"
      ),
  },
];

/** 폴더 안의 모든 것. 링크는 따라가지 않고 가리키는 곳을 적는다. 폴더가 없으면 비어 있다. */
async function treeOf(folder: string) {
  const found: Record<string, string> = {};
  const look = async (at: string): Promise<void> => {
    const info = await orIfMissing(
      () => lstat(at),
      hasErrorCode("ENOENT"),
      undefined
    );
    if (info === undefined) return;
    if (info.isDirectory())
      for (const name of await readdir(at)) await look(path.join(at, name));
    else
      found[path.relative(folder, at)] = info.isSymbolicLink()
        ? `-> ${await readlink(at)}`
        : await readFile(at, "utf8");
  };
  await io(() => look(folder));
  return found;
}

async function setup(connection: Connection) {
  const made = await folders.within(
    folders.make("babojubot-product-homes-"),
    "PRODUCT_HOMES_FOLDER"
  );
  const root = await io(() => realpath(made));
  const state = path.join(root, "docker-state");
  const organizationId = crypto.randomUUID();
  const shared = path.join(root, "organizations", organizationId, "shared");
  const folder = path.join(root, "providers", connection.id);
  const original = path.join(folder, connection.login.at);
  const login = connection.login.contents();
  const received = path.join(root, "received.jsonl");
  // 받은 환경을 적고 가짜 프로그램을 그대로 돌린다.
  const recorder = path.join(root, "recorder.mjs");
  const command = [
    ...fake.written(recorder),
    path.resolve("test-fixtures", connection.fake),
    ...(connection.args ?? []),
  ] as [string, ...string[]];
  await io(async () => {
    await mkdir(state);
    await mkdir(shared, { recursive: true });
    await mkdir(path.dirname(original), { recursive: true });
    await writeFile(original, login, { mode: 0o600 });
    await writeFile(
      recorder,
      `import { appendFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
appendFileSync(${JSON.stringify(received)}, JSON.stringify(process.env) + "\\n");
process.argv.splice(1, 1);
await import(pathToFileURL(process.argv[1]).href);
`
    );
  });
  // 조직 도구와 인증 중계 대신 모든 요청에 빈 답을 준다.
  const server = await acquireListener(
    folders,
    () =>
      http.createServer((req, res) => {
        req.resume();
        res.writeHead(200, { "content-type": "application/json" }).end("{}");
      }),
    { port: 0, host: "127.0.0.1" },
    "the organization tools"
  );
  const { port } = server.address() as net.AddressInfo;
  const container: ContainerSettings = {
    docker: [
      ...fake("fake-docker.mjs"),
      state,
      JSON.stringify({ [connection.program]: command }),
    ],
    image: "babojubot-runner-test",
    owner: "owner-test",
    relay: relayHub,
    lateWork: createLateWork(),
  };
  /** 이제까지 뜬 프로그램의 환경. 컨테이너 안의 것은 들어간 이 컴퓨터의 폴더들도 안다. */
  const programs = async () =>
    jsonLines(
      await io(() =>
        orIfMissing(
          () => readFile(received, "utf8"),
          hasErrorCode("ENOENT"),
          ""
        )
      ),
      environmentSchema
    );
  /**
   * 실행 하나. 프로그램이 도는 동안 제 홈에 설정 하나를 남기고 `during`을 부른다.
   * 실행마다 어댑터를 새로 만들어, 다시 시작한 서버처럼 다른 실행이 도는 것을 모른다.
   */
  async function run(
    execution: Execution,
    during: (home: string) => Promise<void> = async () => {}
  ) {
    const provider = providers.owning(
      connection.create,
      containerCallLimits(connection.limits)
    )({ dataDir: root, command, container });
    const input = request();
    const asked: RunRequest = {
      ...input,
      execution,
      identity: { ...input.identity, organizationId },
      access: { ...input.access, toolsBaseUrl: `http://127.0.0.1:${port}` },
      context: { ...input.context, conversations: [] },
      workspace: { cwd: shared, organization: shared },
    };
    const earlier = (await programs()).length;
    let seen: { home: string; login: string; sources: string[] } | undefined;
    const result = await folders.within(
      provider.adapter.execute(asked, {
        signal: new AbortController().signal,
        emit: async () => {
          if (seen) return;
          // 이 실행의 프로그램이 먼저 뜬다. 로그인을 읽으려고 연결 폴더에 띄우는 서버는 그 뒤다.
          const env = (await programs())[earlier]!;
          const home = env.HOME!;
          const mounts = z
            .array(z.object({ source: z.string() }))
            .parse(JSON.parse(env.FAKE_DOCKER_MOUNTS ?? "[]"));
          seen = {
            home,
            sources: mounts.map((mount) => mount.source),
            login:
              execution === "host"
                ? await io(() => connection.received(home, env))
                : "",
          };
          await io(() =>
            writeFile(path.join(home, `left-by-${execution}`), "settings")
          );
          await during(home);
        },
      }),
      "PROVIDER_EXECUTE"
    );
    expect(result).toMatchObject({ stopReason: "completed", error: null });
    return seen!;
  }
  return { root, folder, original, login, organizationId, run };
}

const apart = (a: string, b: string) =>
  !folderHolds(a, b) && !folderHolds(b, a);
const orders = connections.flatMap((connection) =>
  (
    [
      ["host", "container"],
      ["container", "host"],
    ] as const
  ).map(([first, second]) => ({ id: connection.id, connection, first, second }))
);

describe(
  "the homes of one organization's isolated runs and runs on this machine",
  needs("docker-isolation"),
  () => {
    /** 두 실행이 서로의 홈·로그인·설정을 보지도 바꾸지도 않았다. */
    async function expectApart(
      t: Awaited<ReturnType<typeof setup>>,
      runs: Record<Execution, Awaited<ReturnType<typeof t.run>>>
    ) {
      const { host, container } = runs;
      expect(host.login).toBe(t.login);
      expect(apart(host.home, container.home)).toBe(true);
      for (const source of container.sources) {
        expect(apart(source, host.home)).toBe(true);
        expect(apart(source, t.folder)).toBe(true);
      }
      expect(container.sources).toContain(container.home);
      const inContainer = await treeOf(container.home);
      expect(inContainer).not.toHaveProperty("left-by-host");
      expect(JSON.stringify(inContainer)).not.toContain(secret);
      expect(JSON.stringify(inContainer)).not.toContain(t.folder);
      expect(await treeOf(host.home)).not.toHaveProperty("left-by-container");
      expect(await io(() => readFile(t.original, "utf8"))).toBe(t.login);
    }

    it.each(orders)(
      "$id: a $second run started while a $first run is going leaves its home as it is",
      async ({ connection, first, second }) => {
        const t = await setup(connection);
        let other: Awaited<ReturnType<typeof t.run>> | undefined;
        const ran = await t.run(first, async (home) => {
          const before = await treeOf(home);
          other = await t.run(second);
          expect(await treeOf(home)).toEqual(before);
        });
        await expectApart(
          t,
          first === "host"
            ? { host: ran, container: other! }
            : { host: other!, container: ran }
        );
      }
    );

    it.each(orders)(
      "$id: a $second run after a $first run starts, and leaves its home as it is",
      async ({ connection, first, second }) => {
        const t = await setup(connection);
        const ran = await t.run(first);
        const before = await treeOf(ran.home);
        const other = await t.run(second);
        expect(await treeOf(ran.home)).toEqual(before);
        await expectApart(
          t,
          first === "host"
            ? { host: ran, container: other }
            : { host: other, container: ran }
        );
      }
    );

    it.each(connections)(
      "$id: neither reads, mounts nor changes a home an earlier version left in the connection folder",
      async (connection) => {
        const t = await setup(connection);
        const earlier = path.join(t.folder, "organizations", t.organizationId);
        await io(async () => {
          for (const file of [
            "auth.json",
            "config/.credentials.json",
            "data/synthetic-credentials.json",
            ".gemini/antigravity-cli/antigravity-oauth-token",
          ]) {
            await mkdir(path.dirname(path.join(earlier, file)), {
              recursive: true,
            });
            await writeFile(path.join(earlier, file), '"earlier"');
          }
        });
        const before = await treeOf(earlier);
        const container = await t.run("container");
        const host = await t.run("host");
        expect(await treeOf(earlier)).toEqual(before);
        await expectApart(t, { host, container });
        expect(apart(host.home, t.folder)).toBe(true);
      }
    );
  }
);
