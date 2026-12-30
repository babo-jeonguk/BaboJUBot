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
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  hasErrorCode,
  orIfMissing,
  type Execution,
  type ProviderConnection,
  type RunRequest,
} from "@babojubot/contracts";
import {
  createLateWork,
  folderHolds,
  listeningAddress,
  realClock,
  type Clock,
} from "@babojubot/process";
import { acquireListener } from "@babojubot/process/test-cleanup";
import { needs, testFolders } from "@babojubot/process/testing";
import { describe, expect, it } from "vitest";
import { z } from "zod";
import { createAntigravityProvider } from "./antigravity.ts";
import { createClaudeProvider } from "./claude.ts";
import { createCodexProvider } from "./codex.ts";
import type { ContainerSettings } from "./container.ts";
import { fixtureFile, runtimeFakes } from "./fake-programs-support.ts";
import { sharedFixturePoints } from "./fixture-points-support.ts";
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
    /** 실행의 프로그램이 제 홈을 본 것을 남기기까지. */
    PRODUCT_HOMES_LOOKED: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const fake = runtimeFakes(folders);
const relayHub = sharedRelayHub(folders);
const fixturePoints = sharedFixturePoints(folders);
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
  clock: Clock;
  now: () => Date;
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
  /** 프로그램이 제 홈에서 로그인을 읽는 자리. 없으면 환경 변수로 받는다. */
  place?: string;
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
    place: "auth.json",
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
    place: "data/synthetic-credentials.json",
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
    place: ".gemini/antigravity-cli/antigravity-oauth-token",
  },
];

/** 프로그램이 제 홈에서 본 것. `tree`는 `treeOf`와 같은 모양이고, 로그인이 아직 없으면 `null`이다. */
const lookSchema = z.object({
  home: z.string(),
  login: z.string().nullable(),
  sources: z.array(z.string()),
  tree: z.record(z.string(), z.string()),
});

/**
 * 가짜 프로그램보다 먼저 도는 앞부분: 제 홈을 본 것을 남기고, 시험이 풀 때까지 서 있다가 다시 본 뒤에야 가짜 프로그램을 돌린다.
 * 연결 폴더에서 도는 것(로그인 원본을 읽는 서버)은 실행의 프로그램이 아니라 그대로 보낸다. 한 실행에 프로그램이 둘이면 남기기가 실패한다.
 */
const lookingFirst = (connectionFolder: string) => `
import { lstatSync, readdirSync, readFileSync, readlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { enterFixturePoint } from ${JSON.stringify(pathToFileURL(fixtureFile("fixture-point.ts")).href)};
const [, , given, program, ...args] = process.argv;
const { looks, points, run, place } = JSON.parse(given);
const { HOME: home, CLAUDE_CODE_OAUTH_TOKEN: token } = process.env;
const mounts = JSON.parse(process.env.FAKE_DOCKER_MOUNTS ?? "[]");
const login = () => {
  if (place === undefined) return token ?? null;
  const at = path.join(home, place);
  const from = mounts.find((mount) => mount.target === at)?.source ?? at;
  return lstatSync(from, { throwIfNoEntry: false }) ? readFileSync(from, "utf8") : null;
};
const look = (when) => {
  const tree = {};
  const walk = (folder) => {
    for (const name of readdirSync(folder)) {
      const at = path.join(folder, name);
      const info = lstatSync(at);
      if (info.isDirectory()) walk(at);
      else tree[path.relative(home, at)] = info.isSymbolicLink() ? "-> " + readlinkSync(at) : readFileSync(at, "utf8");
    }
  };
  walk(home);
  const seen = { home, login: login(), sources: mounts.map((mount) => mount.source), tree };
  writeFileSync(path.join(looks, run + "-" + when + ".json"), JSON.stringify(seen), { flag: "wx" });
};
if (home !== ${JSON.stringify(connectionFolder)}) {
  look("started");
  await enterFixturePoint(points, run + ":started", run + ":go").released;
  look("released");
  await enterFixturePoint(points, run + ":released").recorded;
}
process.argv.splice(1, process.argv.length - 1, program, ...args);
await import(pathToFileURL(program).href);
`;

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
  const looks = path.join(root, "looks");
  const wrapper = path.join(root, "looking-first.mjs");
  const points = fixturePoints.scene();
  await io(async () => {
    await mkdir(state);
    await mkdir(looks);
    await mkdir(shared, { recursive: true });
    await mkdir(path.dirname(original), { recursive: true });
    await writeFile(original, login, { mode: 0o600 });
    await writeFile(wrapper, lookingFirst(folder));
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
  const { port } = listeningAddress(server);
  /** 프로그램을 띄우고 그것이 제 홈을 본 데까지. 프로그램은 `finish`가 풀 때까지 그 자리에 서 있다. */
  async function start(execution: Execution) {
    const runName = `${execution}-run`;
    const command = [
      ...fake.written(wrapper),
      JSON.stringify({
        looks,
        points: points.address,
        run: runName,
        place: connection.place,
      }),
      path.resolve("test-fixtures", connection.fake),
      ...(connection.args ?? []),
    ] as [string, ...string[]];
    const container: ContainerSettings = {
      docker: [
        ...fake("fake-docker.mjs"),
        state,
        JSON.stringify({ [connection.program]: command }),
      ],
      image: "babojubot-runner-test",
      owner: "owner-test",
      relay: relayHub,
      lateWork: createLateWork({ clock: realClock }),
    };
    // 실행마다 어댑터를 새로 만들어, 다시 시작한 서버처럼 다른 실행이 도는 것을 모른다.
    const provider = providers.owning(
      connection.create,
      containerCallLimits(connection.limits)
    )({
      dataDir: root,
      command,
      container,
      clock: realClock,
      now: () => new Date(),
    });
    const input = request();
    const asked: RunRequest = {
      ...input,
      execution,
      identity: { ...input.identity, organizationId },
      access: { ...input.access, toolsBaseUrl: `http://127.0.0.1:${port}` },
      context: { ...input.context, conversations: [] },
      workspace: { cwd: shared, organization: shared },
    };
    const running = provider.adapter.execute(asked, {
      signal: new AbortController().signal,
      emit: async () => {},
    });
    const looked = async (when: "started" | "released") => {
      await points.reached(`${runName}:${when}`, "PRODUCT_HOMES_LOOKED", {
        endsWith: running,
      });
      return lookSchema.parse(
        JSON.parse(
          await io(() =>
            readFile(path.join(looks, `${runName}-${when}.json`), "utf8")
          )
        )
      );
    };
    const started = await looked("started");
    const { home, sources } = started;
    await io(() =>
      writeFile(path.join(home, `left-by-${execution}`), "settings")
    );
    const before = await treeOf(home);
    return {
      home,
      /** 프로그램이 서 있는 동안 홈은 그대로였고, 풀린 프로그램도 제 홈과 로그인을 처음 그대로 본다. */
      async finish() {
        expect(await treeOf(home)).toEqual(before);
        // 붙들린 프로그램이 이제 풀렸다: 그 전에는 서 있었다.
        expect(points.release(`${runName}:go`)).toBe(1);
        const released = await looked("released");
        expect(released).toEqual({ ...started, tree: before });
        const result = await folders.within(running, "PROVIDER_EXECUTE");
        expect(result).toMatchObject({ stopReason: "completed", error: null });
        const { place } = connection;
        // OpenCode는 뜬 뒤에 로그인을 받으므로 이 컴퓨터의 실행이 받은 로그인은 끝난 홈에서 읽는다.
        const loginSeen =
          execution === "host" && place !== undefined
            ? await io(() => readFile(path.join(home, place), "utf8"))
            : released.login;
        return { home, sources, login: loginSeen };
      },
    };
  }
  const run = async (execution: Execution) => (await start(execution)).finish();
  return { root, folder, original, login, organizationId, start, run };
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
      expect(container.login ?? "").not.toContain(secret);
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
        const held = await t.start(first);
        const other = await t.run(second);
        const ran = await held.finish();
        await expectApart(
          t,
          first === "host"
            ? { host: ran, container: other }
            : { host: other, container: ran }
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
      "$id: neither runs in, mounts nor changes a home an earlier version left in the connection folder",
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
