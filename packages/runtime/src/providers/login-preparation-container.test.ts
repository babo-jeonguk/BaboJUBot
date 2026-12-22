import { mkdir, readFile, realpath, stat, writeFile } from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import type { RunRequest } from "@babojubot/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAntigravityProvider } from "./antigravity.ts";
import { createCodexProvider } from "./codex.ts";
import type { ContainerSettings } from "./container.ts";
import type { CredentialRelay } from "./credential-relay.ts";
import {
  request,
  antigravityCallLimits,
  codexCallLimits,
  containerCallLimits,
} from "./test-support.ts";
import { acquireListener, awaitedLater } from "@babojubot/process/test-cleanup";
import {
  callArming,
  type TieredArmingOwner,
} from "@babojubot/process/call-arming";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { insideFolder, stageTierMs } from "@babojubot/process/test-support";
import { providerOwnership } from "./test-folders.ts";
import { sharedRelayHub } from "./shared-relay-hub-support.ts";
import {
  connectionsFor,
  control,
  fixture,
  holdAt,
  resetDoubles,
  resetGate,
  setRefusal,
  spawned,
} from "./login-preparation-doubles-support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 로그인 준비 컨테이너 시험 폴더가 만들어지기까지. */
    LOGIN_PREP_CONTAINER_FOLDER: Record<string, never>;
    /** 로그인 준비 컨테이너 시험의 파일 읽기·쓰기·확인. */
    LOGIN_PREP_CONTAINER_IO: Record<string, never>;
    /** 붙잡은 파일 작업에 실행이 닿기까지. */
    LOGIN_PREP_CONTAINER_HOLD: Record<string, never>;
  }
}

vi.mock("@babojubot/process", async (original) =>
  (await import("./login-preparation-doubles-support.ts")).processDouble(
    await original()
  )
);
vi.mock("node:fs/promises", async (original) =>
  (await import("./login-preparation-doubles-support.ts")).fsDouble(
    await original()
  )
);

/**
 * 정리는 붙잡은 작업을 풀고 실행에 멈춤 신호를 보내 돌아오기를 기다린 뒤 서버를 닫고 대역 칸을 되돌리며, 모두 확인했을 때만 폴더를 지운다.
 * 실행이 돌아온 것은 그 프로그램이 끝났다는 증거가 아니다: 제품 프로바이더는 프로그램의 끝을 확인하지 못해도 정상으로 돌아온다.
 */
const folders = testFolders({ tier: "process" });
const relayHub = sharedRelayHub(folders);
const providers = providerOwnership(folders);
// 대역 칸 되돌리기는 시험마다 맨 먼저 맡겨 맨 나중에 놓는다(실행이 돌아온 뒤). gate는 정리의 첫 동기 단계에서 끈다(붙잡힌 작업 풀기와
// 함께, 실행을 멈추기 전).
beforeEach(() => {
  folders.atClose(resetGate);
  folders.restore(resetDoubles, "the doubles' reset");
});

const connections = connectionsFor(
  {
    codex: createCodexProvider,
    antigravity: createAntigravityProvider,
  },
  {
    codex: containerCallLimits(codexCallLimits),
    antigravity: containerCallLimits(antigravityCallLimits),
  }
);

/** HTTP 검사가 없는 장면이 쓰는 폴더와 대역 프로그램·컨테이너 설정. 시험마다 새로 만든다. */
async function prepare(connection: (typeof connections)[number]) {
  const made = await folders.within(
    folders.make("babojubot-login-prep-"),
    "LOGIN_PREP_CONTAINER_FOLDER"
  );
  const root = await folders.step("LOGIN_PREP_CONTAINER_IO", () =>
    realpath(made)
  );
  // 받은 환경을 남기고 끝나는 프로그램이라 프로바이더 실행은 실패하지만, 프로세스를 띄웠는지·어느 폴더로 띄웠는지는 남는다.
  // 컨테이너 안에서 돌면 붙인 자리(FAKE_DOCKER_MOUNTS)를 그때 모두 훑어 로그인 내용이 든 파일을 남긴다.
  // 실행 시도의 임시 자리는 실행이 끝나면 지워지므로 끝난 뒤에는 볼 수 없다.
  const script = path.join(root, "dump-env.cjs");
  const dump = path.join(root, "env.jsonl");
  const scans = path.join(root, "mount-scans.jsonl");
  const state = path.join(root, "docker-state");
  const folder = path.join(root, "providers", connection.id);
  const original = path.join(folder, "login", connection.original);
  await folders.step("LOGIN_PREP_CONTAINER_IO", async () => {
    await writeFile(
      script,
      `require("node:fs").appendFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env) + "\\n");
if (process.env.FAKE_DOCKER_MOUNTS !== undefined)
  require(${JSON.stringify(fixture("mount-scan.ts"))}).scanMounts(${JSON.stringify(scans)}, "synthetic-login");`
    );
    await mkdir(state);
    await mkdir(path.dirname(original), { recursive: true });
    await writeFile(original, '{"synthetic-login":1}', { mode: 0o600 });
  });
  const dumper: [string, ...string[]] = [process.execPath, script];
  const container: ContainerSettings = {
    docker: [
      process.execPath,
      fixture("fake-docker.mjs"),
      state,
      JSON.stringify({ codex: dumper, agy: dumper }),
    ],
    image: "babojubot-runner-test",
    owner: "owner-test",
    relay: relayHub,
  };
  const requestFor = async (
    organizationId: string,
    execution?: "container"
  ): Promise<RunRequest> => {
    const input = request();
    input.identity.organizationId = organizationId;
    input.context.organization.id = organizationId;
    const shared = path.join(root, "organizations", organizationId, "shared");
    await folders.step("LOGIN_PREP_CONTAINER_IO", () =>
      mkdir(shared, { recursive: true })
    );
    return {
      ...input,
      ...(execution ? { execution } : {}),
      workspace: { cwd: shared, organization: shared },
    };
  };
  const organization = (organizationId: string) =>
    path.join(folder, "organizations", organizationId);
  const loginAt = (organizationId: string) =>
    path.join(organization(organizationId), ...connection.place);
  /** 프로그램이 돌기 전에는 파일이 없다. */
  const records = async (file: string) =>
    folders.step("LOGIN_PREP_CONTAINER_IO", async () =>
      (
        await orIfMissing(
          () => readFile(file, "utf8"),
          hasErrorCode("ENOENT"),
          ""
        )
      )
        .split("\n")
        .filter(Boolean)
        .map((line) => JSON.parse(line) as unknown)
    );
  const dumps = async () => (await records(dump)) as NodeJS.ProcessEnv[];
  /** 컨테이너 실행마다 붙인 자리와 그 안에서 로그인 내용이 든 파일(실행 중에 훑은 것). */
  const mountScans = async () =>
    (await records(scans)) as { sources: string[]; holding: string[] }[];
  const runMounts = async () =>
    folders.step("LOGIN_PREP_CONTAINER_IO", async () =>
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
  return {
    root,
    folder,
    original,
    /** 연결 폴더의 로그인 자리. 링크를 만들 수 없으면 원본이 여기 보통 파일로 있다. */
    connectionPlace: path.join(folder, ...connection.place),
    requestFor,
    organization,
    loginAt,
    dumps,
    runMounts,
    mountScans,
    dumper,
    container,
  };
}

/** HTTP 검사가 없는 장면: 상류 서버와 중계 HTTP 서버를 얻지 않는다. */
async function isolatedSetup(connection: (typeof connections)[number]) {
  const env = await prepare(connection);
  const created = connection.create({
    dataDir: env.root,
    command: env.dumper,
    container: env.container,
  });
  const provider = providers.ownProvider(created, connection.limits);
  return { ...env, provider };
}

/** 중계 HTTP 검사를 하는 장면: 상류 서버와 중계 HTTP 서버를 얻는다. */
async function relayedSetup(connection: (typeof connections)[number]) {
  const env = await prepare(connection);
  const listen = async (handler: http.RequestListener) => {
    const server = await acquireListener(
      folders,
      () => http.createServer(handler),
      { port: 0, host: "127.0.0.1" },
      "a mock server"
    );
    return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  };
  const upstreamSeen: (string | undefined)[] = [];
  const upstream = await listen((req, res) => {
    upstreamSeen.push(req.headers.authorization);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const created = connection.create({
    dataDir: env.root,
    command: env.dumper,
    container: env.container,
    relay: { upstream, verified: true },
  });
  const provider = providers.ownProvider(created, connection.limits);
  const relay = provider.credentialRelay as CredentialRelay;
  // 엿볼 중계는 제품 factory가 만든 뒤에만 있어, 되돌리기를 만든 자리에서 소유자에 맡긴다.
  const granted = ownedSpy(folders, () => vi.spyOn(relay, "grant"));
  const grants = () => granted.mock.results.map(({ value }) => value.token);
  const handed: { onHanded?: () => void } = {};
  const relayUrl = await listen((req, res) => {
    relay.handle(req, res);
    handed.onHanded?.();
  });
  /** 살아 있는 권한이면 403(경로 거절), 거둔 권한이면 401이다. */
  const relayStatus = async (token: string) =>
    folders.step(
      "LOGIN_PREP_CONTAINER_IO",
      async (signal) => {
        const response = await fetch(`${relayUrl}/not-a-route`, {
          method: "POST",
          headers: { authorization: `Bearer ${token}` },
          signal,
        });
        const { status } = response;
        await response.body?.cancel();
        return status;
      },
      { cancel: { endMs: stageTierMs.step } }
    );
  return {
    ...env,
    upstreamSeen,
    relay,
    relayUrl,
    handed,
    provider,
    grants,
    relayStatus,
  };
}

/**
 * 실행 시도 폴더(`babojubot-attempt-*`)는 공유 임시 폴더에 무작위 이름으로 생겨 경로로 그 시험의 것을 가를 수 없다.
 * 그래서 그 폴더의 작업은 그 시험이 감싼 실행의 문맥인지로 가른다.
 */
const runCalls = callArming<{ test: string }, TieredArmingOwner>();

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
const noIsolation = process.platform === "win32";

describe.each(connections)("$name", (connection) => {
  it.skipIf(noIsolation)(
    "does not start the container when cancelled while the run's own login file is being written, takes the grant back and deletes the run's folder",
    async () => {
      const env = await relayedSetup(connection);
      const a = crypto.randomUUID();
      // 그 시험의 실행 호출(대역이 불린 순간의 문맥) 안에서 실행 시도 폴더에 쓰는 첫 파일을 붙잡는다.
      const thisRun = { test: "own login file" };
      const held = holdAt(
        folders,
        "writeFile",
        (file) =>
          runCalls.current() === thisRun &&
          path.basename(path.dirname(file)).startsWith("babojubot-attempt-")
      );
      const cancel = new AbortController();
      const input = await env.requestFor(a, "container");
      const running = awaitedLater(
        runCalls.run(
          thisRun,
          () => env.provider.adapter.execute(input, control(cancel.signal)),
          folders
        )
      );
      await folders.wait(held.arrived, "LOGIN_PREP_CONTAINER_HOLD");
      const attemptFile = held.entered();
      expect(env.grants()).toHaveLength(1);
      expect(await env.relayStatus(env.grants()[0]!)).toBe(403);
      cancel.abort();
      held.release();
      const result = await folders.within(running, "PROVIDER_EXECUTE");
      expect(result.stopReason).toBe("cancelled");
      expect(spawned).toEqual([]);
      expect(await env.relayStatus(env.grants()[0]!)).toBe(401);
      expect(
        await folders.step("LOGIN_PREP_CONTAINER_IO", () =>
          orIfMissing(
            async () => (await stat(path.dirname(attemptFile))).isDirectory(),
            hasErrorCode("ENOENT"),
            "absent"
          )
        )
      ).toBe("absent");
      const left = await folders.step("LOGIN_PREP_CONTAINER_IO", () =>
        orIfMissing(
          () => readFile(env.loginAt(a), "utf8"),
          hasErrorCode("ENOENT"),
          ""
        )
      );
      expect(left).not.toContain(env.grants()[0]!);
      expect(
        await folders.step("LOGIN_PREP_CONTAINER_IO", () =>
          readFile(env.original, "utf8")
        )
      ).toBe('{"synthetic-login":1}');
      // 다음 조직의 준비는 막히지 않는다.
      await folders.within(
        env.provider.adapter.execute(
          await env.requestFor(crypto.randomUUID(), "container"),
          control()
        ),
        "PROVIDER_EXECUTE"
      );
      // 정리의 docker 명령(rm·inspect)도 공용 실행으로 띄우므로, 실행 시도를 띄운 docker run만 센다.
      expect(spawned.filter((command) => command.includes("run"))).toHaveLength(
        1
      );
    }
  );

  it.skipIf(noIsolation)(
    "runs an isolated attempt in the organization's product folder on a machine that cannot create links, with no connection folder, login folder or login in any mount",
    async () => {
      const env = await isolatedSetup(connection);
      const refuse = { in: env.folder, code: "EPERM", refused: [] as string[] };
      setRefusal(refuse);
      const a = crypto.randomUUID();
      await folders.within(
        env.provider.adapter.execute(
          await env.requestFor(a, "container"),
          control()
        ),
        "PROVIDER_EXECUTE"
      );
      // 거절은 연결 자리에 링크를 만들려 할 때 났다(제품은 링크를 그 자리의 폴더에 임시 이름으로 먼저 만든다).
      expect([...new Set(refuse.refused.map(path.dirname))]).toEqual([
        path.dirname(env.connectionPlace),
      ]);
      const [mounts] = await env.runMounts();
      const sources = (mounts ?? []).map(
        (mount) => /source=([^,]+)/.exec(mount)![1]!
      );
      expect(
        sources.filter((source) => insideFolder(env.folder, source))
      ).toEqual([env.organization(a)]);
      // 붙인 자리는 실행 중에 모두 훑었고(실행이 끝나면 임시 자리는 지워진다), 로그인 내용이 든 파일은 없다.
      expect(await env.mountScans()).toEqual([{ sources, holding: [] }]);
      expect((await env.dumps()).map((one) => one.HOME)).toEqual([
        env.organization(a),
      ]);
    }
  );
});
