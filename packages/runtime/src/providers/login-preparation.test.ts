import type { Acquiring } from "@babojubot/process/test-cleanup";
import {
  lstat,
  mkdir,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import http from "node:http";
import type net from "node:net";
import path from "node:path";
import type { ProviderConnection, RunRequest } from "@babojubot/contracts";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { createAntigravityProvider } from "./antigravity.ts";
import { createCodexProvider } from "./codex.ts";
import type { ContainerSettings } from "./container.ts";
import type { CredentialRelay } from "./credential-relay.ts";
import {
  attachedRelayHub,
  request,
  runnerMs,
  waitMs,
  antigravityCallLimits,
  codexCallLimits,
  containerCallLimits,
} from "./test-support.ts";
import { insideFolder, realPlace } from "@babojubot/process/test-support";
import {
  acquireListener,
  folderMakeMs,
  listenerListenMs,
} from "@babojubot/process/test-cleanup";
import { callArming } from "@babojubot/process/call-arming";
import { hasErrorCode, orIfMissing } from "@babojubot/contracts";
import { ownedSpy, testFolders } from "@babojubot/process/testing";
import { providerOwnership, type CallLimits } from "./test-folders.ts";
import { awaitedLater } from "@babojubot/process/test-cleanup";

// 로그인을 파일로 같이 쓰는 Codex·Antigravity의 실행 준비(#146). 조직 신원 확인 → 연결 로그인 준비 → 격리 실행이면 흔적 검사·
// 실행 시도 전용 로그인 파일, 격리를 끈 실행이면 조직 자리 링크 → 돌 제품 폴더 → 프로세스 시작. 준비 중에 취소하면 시작한
// 파일 작업은 끝내고 프로세스는 띄우지 않는다. 링크를 만들 수 없는 컴퓨터에서도 격리 실행은 조직 제품 폴더로만 돈다.

/**
 * 띄운 프로세스(이 컴퓨터의 프로그램이나 docker)의 명령. 실제로 프로세스를 시작했는지 여기서 본다. 실행 시도는 공용 실행(`launchTree`)
 * 하나로만 띄우므로 그 입구를 본다(감독 실행기로 띄워 cross-spawn을 거치지 않는다).
 */
let spawned: string[][] = [];
vi.mock("@babojubot/process", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@babojubot/process")>();
  const launchTree = ((options: Parameters<typeof actual.launchTree>[0]) => {
    spawned.push([...options.command, ...options.args]);
    return actual.launchTree(options);
  }) as typeof actual.launchTree;
  return { ...actual, launchTree };
});

type Operation = "symlink" | "writeFile" | "rename";
/**
 * 붙잡아 둘 파일 작업 하나. 그 작업에 들어오면 알리고, 풀어 줄 때까지 기다린 뒤 실제로 한다. 한 번만 붙잡는다: 그 표시는 이 객체가
 * 가진다(`claim`이 맞으면 표시하고 기다릴 것을 돌려준다). 대역은 불린 순간 지금의 gate를 잡고 그 객체에만 묻는다.
 */
type Gate = {
  claim: (operation: Operation, file: string) => Promise<void> | undefined;
};
let gate: Gate | undefined;
/**
 * 로그인 옮기기와 중계 읽기의 차례를 보는 끼움(#209). `afterRename`은 그 rename을 한 뒤 불리고, 기다릴 것을 돌려주면 그동안 다음
 * 작업을 붙잡는다. `onRead`는 파일 읽기를 시작할 때 불린다.
 */
let race:
  | {
      afterRename?: (from: string, to: string) => Promise<void> | undefined;
      onRead?: (file: string) => void;
    }
  | undefined;
/**
 * 이 폴더(`in`, 그 시험의 연결 폴더) 안의 링크 만들기를 이 오류 코드로 거절한다(권한 없는 Windows·링크를 모르는 파일 시스템).
 * 그 시험의 폴더로 고르고, 거절한 링크의 경로를 `refused`에 남긴다(시험이 거절이 실제로 그 자리에서 났는지 본다, #286). handle을
 * 거친 경로(`/proc/self/fd/<n>/…`)는 시험이 handle을 닫은 뒤에도 볼 수 있게 폴더의 실제 경로로 남긴다.
 */
let refusal: { in: string; code: string; refused: string[] } | undefined;
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    symlink: (...args: Parameters<typeof actual.symlink>) => {
      // 결함과 gate는 불린 순간(기다리기 전) 읽는다.
      const current = gate;
      if (refusal && insideFolder(refusal.in, String(args[1]))) {
        const link = String(args[1]);
        refusal.refused.push(realPlace(link));
        return Promise.reject(
          Object.assign(new Error(`${refusal.code}: cannot link`), {
            code: refusal.code,
          })
        );
      }
      const held = current?.claim("symlink", String(args[1]));
      return held
        ? held.then(() => actual.symlink(...args))
        : actual.symlink(...args);
    },
    rename: async (...args: Parameters<typeof actual.rename>) => {
      // 끼움·gate는 불린 순간 잡는다. 기다린 뒤 칸을 다시 찾으면 그 사이 afterEach·다음 시험이 바꾼 것을 부른다.
      const afterRename = race?.afterRename;
      const held = gate?.claim("rename", String(args[0]));
      await held;
      await actual.rename(...args);
      await afterRename?.(String(args[0]), String(args[1]));
    },
    readFile: ((...args: Parameters<typeof actual.readFile>) => {
      race?.onRead?.(String(args[0]));
      return actual.readFile(...args);
    }) as typeof actual.readFile,
    writeFile: (...args: Parameters<typeof actual.writeFile>) => {
      const held = gate?.claim("writeFile", String(args[0]));
      return held
        ? held.then(() => actual.writeFile(...args))
        : actual.writeFile(...args);
    },
  };
});

/**
 * 이 파일의 시험 자원 소유자. 시험 폴더, 모의 서버, 시험이 만든 프로바이더 연결의 실행을 같은 정리 사슬 하나가 맡는다: 첫 동기 단계에서
 * 시험이 붙잡은 작업을 풀고(`hold`, gate), 실행에 멈춤 신호를 보내 돌아오기를 기다린 뒤 서버를 닫고 대역 칸을 되돌리며, 모두
 * 확인했을 때만 폴더를 지운다. 실행이 돌아온 것은 그 프로그램이 끝났다는 증거가 아니다(제품 프로바이더는 프로그램의 끝을 확인하지
 * 못해도 정상으로 돌아온다). 끝의 확인은 #286 3b-3에서 더한다.
 */
const folders = testFolders();
/** 이 파일의 프로바이더 연결·실행 시도·트리를 같은 소유자에 맡기는 입구. */
const providers = providerOwnership(folders);
/**
 * 실행의 기대한 거절을 소유자의 `rejection`으로 받아 그 이유를 돌려준다(받지 않은 거절은 정리가 원인과 함께 알린다). 거절은 실행을
 * 시작하기 전의 확인에서 나므로 그 연결의 실행 상한(`ms`)으로 기다린다.
 */
const runRefusal = (running: Acquiring<unknown>, ms: number) =>
  folders.rejection(running, ms, "the run was not refused");
// 대역 칸 되돌리기는 시험마다 맨 먼저 맡겨 맨 나중에 놓는다(실행이 돌아온 뒤). gate는 정리의 첫 동기 단계에서 끈다(붙잡힌 작업 풀기와
// 함께, 실행을 멈추기 전).
beforeEach(() => {
  folders.atClose(() => {
    gate = undefined;
  });
  folders.own(async () => {
    refusal = undefined;
    spawned = [];
    race = undefined;
  }, "the doubles' reset");
});
/**
 * 붙잡아 둘 것 하나(이 시험의 소유자 gate). `release`를 부르거나 정리가 열 때까지 `held()`가 기다린다. 정리는 첫 동기 단계에서 연다:
 * 그 뒤 실행을 멈추고 돌아오기를 기다리는 단계가 이 작업에 걸리지 않는다.
 */
function hold() {
  const gate = folders.gate();
  return {
    held: () => gate.wait(new AbortController().signal),
    release: () => gate.open(),
  };
}
const fixture = (name: string) => path.resolve("test-fixtures", name);
/** 모의 서버. 이 파일의 소유자가 듣기 시도부터 닫힘까지를 얻는다(`acquireListener`). */
const listen = async (handler: http.RequestListener) => {
  const server = await acquireListener(
    folders,
    () => http.createServer(handler),
    { port: 0, host: "127.0.0.1" },
    "a mock server"
  );
  return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
};
const control = (signal = new AbortController().signal) => ({
  signal,
  emit: async () => {},
});

type Create = (options: {
  dataDir: string;
  command?: readonly [string, ...string[]];
  container?: ContainerSettings;
  relay?: { upstream?: string; verified?: boolean };
}) => ProviderConnection;
const connections: {
  name: string;
  id: string;
  create: Create;
  /** 이 연결의 호출 끝 상한(컨테이너로 돈다). 정리와 본문 기다림이 같이 쓴다. */
  limits: CallLimits;
  /** 제품 폴더 안 로그인 자리. */
  place: string[];
  /** 로그인 전용 폴더의 원본 이름. */
  original: string;
  /** 잘못된 조직 ID를 받은 실행이 끝나는 방식. Codex는 던지고, Antigravity는 실패로 돌려준다(변경 전과 같음). */
  invalidOrganization: "throws" | "fails";
  /** 그 접근 토큰을 담은 연결의 로그인(합성)과, 중계가 그 로그인을 넣어 보내는 모델 요청 경로. */
  login: (access: string) => string;
  route: string;
}[] = [
  {
    name: "Codex (app-server)",
    id: "codex",
    create: createCodexProvider,
    limits: containerCallLimits(codexCallLimits),
    place: ["auth.json"],
    original: "auth.json",
    invalidOrganization: "throws",
    login: (access) =>
      JSON.stringify({
        tokens: { access_token: access, account_id: "synthetic-account" },
      }),
    route: "/responses",
  },
  {
    name: "Codex (exec)",
    id: "codex",
    create: (options) => createCodexProvider({ ...options, mode: "exec" }),
    limits: containerCallLimits(codexCallLimits),
    place: ["auth.json"],
    original: "auth.json",
    invalidOrganization: "throws",
    login: (access) =>
      JSON.stringify({
        tokens: { access_token: access, account_id: "synthetic-account" },
      }),
    route: "/responses",
  },
  {
    name: "Antigravity",
    id: "antigravity",
    create: createAntigravityProvider,
    limits: containerCallLimits(antigravityCallLimits),
    place: [".gemini", "antigravity-cli", "antigravity-oauth-token"],
    original: "antigravity-oauth-token",
    invalidOrganization: "fails",
    login: (access) =>
      JSON.stringify({
        token: {
          access_token: access,
          expiry: new Date(Date.now() + 3_600_000).toISOString(),
        },
      }),
    route: "/v1internal:streamGenerateContent",
  },
];

/** `setup`이 차례로 기다리는 상한: 시험 폴더 만들기, 상류 서버와 중계 서버의 듣기. */
const setupWaits = [folderMakeMs, listenerListenMs, listenerListenMs];
async function setup(connection: (typeof connections)[number]) {
  const root = await realpath(
    await folders.within(
      folders.make("babojubot-login-prep-"),
      folderMakeMs,
      "the login-preparation folder was not made"
    )
  );
  // 받은 환경을 남기고 끝나는 프로그램. 프로바이더 실행은 실패하지만 프로세스를 띄웠는지·어느 폴더로 띄웠는지는 남는다.
  // 컨테이너 안에서 돌면(가짜 docker가 붙인 자리를 FAKE_DOCKER_MOUNTS로 준다) 붙인 자리를 그때 모두 훑어 로그인 내용이 든 파일을
  // 남긴다(`test-fixtures/mount-scan.ts`). 실행 시도의 임시 자리는 실행이 끝나면 지워지므로 끝난 뒤에는 볼 수 없다.
  const script = path.join(root, "dump-env.cjs");
  const dump = path.join(root, "env.jsonl");
  const scans = path.join(root, "mount-scans.jsonl");
  await writeFile(
    script,
    `require("node:fs").appendFileSync(${JSON.stringify(dump)}, JSON.stringify(process.env) + "\\n");
if (process.env.FAKE_DOCKER_MOUNTS !== undefined)
  require(${JSON.stringify(fixture("mount-scan.ts"))}).scanMounts(${JSON.stringify(scans)}, "synthetic-login");`
  );
  const dumper: [string, ...string[]] = [process.execPath, script];
  const state = path.join(root, "docker-state");
  await mkdir(state);
  const container: ContainerSettings = {
    docker: [
      process.execPath,
      fixture("fake-docker.mjs"),
      state,
      JSON.stringify({ codex: dumper, agy: dumper }),
    ],
    image: "babojubot-runner-test",
    owner: "owner-test",
    relay: attachedRelayHub(folders),
  };
  const folder = path.join(root, "providers", connection.id);
  const original = path.join(folder, "login", connection.original);
  await mkdir(path.dirname(original), { recursive: true });
  await writeFile(original, '{"synthetic-login":1}', { mode: 0o600 });
  /** 모의 모델 서비스. 중계가 넣어 보낸 인증을 남기고 200으로 답한다. */
  const upstreamSeen: (string | undefined)[] = [];
  const upstream = await listen((req, res) => {
    upstreamSeen.push(req.headers.authorization);
    req.resume();
    res.writeHead(200, { "content-type": "application/json" }).end("{}");
  });
  const created = connection.create({
    dataDir: root,
    command: dumper,
    container,
    relay: { upstream, verified: true },
  });
  // 시험이 시작하는 실행은 정리에 등록한 뒤 시작한다(`ownProvider`): 정리가 멈춤 신호를 보내고 돌아오기를 기다린다. 만든 연결을 바꾸지
  // 않고, 감싼 새 연결을 시험에 넘긴다.
  const provider = providers.ownProvider(created, connection.limits);
  const relay = provider.credentialRelay as CredentialRelay;
  // 발급을 바꾸지 않고 기록만 하는 관찰 spy.
  // 엿볼 중계는 제품 factory가 만든 뒤에만 있다. 되돌리기는 만든 자리에서 소유자에 맡긴다.
  const granted = ownedSpy(folders, () => vi.spyOn(relay, "grant"));
  const grants = () => granted.mock.results.map(({ value }) => value.token);
  /** 중계가 받은 요청을 넘겨받은 뒤 부르는 함수. */
  const handed: { onHanded?: () => void } = {};
  const relayUrl = await listen((req, res) => {
    relay.handle(req, res);
    handed.onHanded?.();
  });
  /** 중계에 그 권한으로 경로 밖 요청을 보낸 응답 코드. 살아 있는 권한이면 403(경로 거절), 거둔 권한이면 401이다. */
  const relayStatus = async (token: string) =>
    (
      await fetch(`${relayUrl}/not-a-route`, {
        method: "POST",
        headers: { authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(5_000),
      })
    ).status;
  const requestFor = async (
    organizationId: string,
    execution?: "container"
  ): Promise<RunRequest> => {
    const input = request();
    input.identity.organizationId = organizationId;
    input.context.organization.id = organizationId;
    const shared = path.join(root, "organizations", organizationId, "shared");
    await mkdir(shared, { recursive: true });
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
  /** 프로그램이 남긴 줄. 프로그램이 돌기 전에는 파일이 없다(없음만 빈 기록으로 보고, 그 밖의 읽기 실패는 드러낸다). */
  const records = async (file: string) =>
    (
      await orIfMissing(
        () => readFile(file, "utf8"),
        hasErrorCode("ENOENT"),
        ""
      )
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as unknown);
  const dumps = async () => (await records(dump)) as NodeJS.ProcessEnv[];
  /** 컨테이너 실행마다 붙인 자리와 그 안에서 로그인 내용이 든 파일(실행 중에 훑은 것). */
  const mountScans = async () =>
    (await records(scans)) as { sources: string[]; holding: string[] }[];
  const runMounts = async () =>
    (await readFile(path.join(state, "calls.jsonl"), "utf8"))
      .trim()
      .split("\n")
      .map((line) => JSON.parse(line) as { args: string[] })
      .filter((call) => call.args.includes("run"))
      .map((call) =>
        call.args.flatMap((arg, i) =>
          arg === "--mount" ? [call.args[i + 1]!] : []
        )
      );
  return {
    root,
    folder,
    original,
    /** 연결 폴더의 로그인 자리. 링크를 만들 수 없으면 원본이 여기 보통 파일로 있다. */
    connectionPlace: path.join(folder, ...connection.place),
    upstreamSeen,
    relay,
    relayUrl,
    handed,
    provider,
    grants,
    relayStatus,
    requestFor,
    organization,
    loginAt,
    dumps,
    runMounts,
    mountScans,
  };
}

/**
 * 그 파일 작업에 들어올 때까지 기다리게 붙잡는다(이 시험의 소유자 gate: 본문이 풀지 못하고 실패해도 정리의 첫 동기 단계가 연다).
 * `reached`는 그 작업이 gate에 닿기를 상한 안에서 기다려 그 파일을 돌려주고, `release`를 부르면 그 작업을 실제로 한다.
 */
function holdAt(operation: Operation, matches: (file: string) => boolean) {
  const held = folders.gate();
  const entered: { file?: string } = {};
  gate = {
    claim(asked, file) {
      if (entered.file !== undefined || asked !== operation || !matches(file))
        return undefined;
      entered.file = file;
      return held.wait(new AbortController().signal);
    },
  };
  return {
    reached: async () => {
      await held.arrived(waitMs, `no ${operation} reached the gate`);
      return entered.file!;
    },
    release: () => held.open(),
  };
}

/**
 * 시험이 감싼 실행 호출. 실행 시도 폴더(`babojubot-attempt-*`)는 공유 임시 폴더에 무작위 이름으로 생겨 경로로 그 시험의 것을 가를 수
 * 없으므로, 그 폴더의 작업을 붙잡을 때는 그 시험이 감싼 실행의 문맥인지로 가른다(`@babojubot/process/call-arming`).
 */
const runCalls = callArming<{ test: string }>();

// Windows는 Docker 격리를 지원하지 않는다(docs/providers.md 격리 실행).
const noIsolation = process.platform === "win32";

describe.each(connections)("$name", (connection) => {
  it(
    "does not start the program when cancelled while the organization's login link is being made, and finishes the link first",
    async () => {
      const env = await setup(connection);
      const a = crypto.randomUUID();
      const held = holdAt("symlink", (file) =>
        insideFolder(env.organization(a), file)
      );
      const cancel = new AbortController();
      const running = awaitedLater(
        env.provider.adapter.execute(
          await env.requestFor(a),
          control(cancel.signal)
        )
      );
      await held.reached();
      cancel.abort();
      held.release();
      const result = await folders.within(
        running,
        connection.limits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("cancelled");
      expect(spawned).toEqual([]);
      // 시작한 링크 작업은 끝났다. 조직 자리는 원본을 가리키고 원본은 그대로다.
      expect(await readlink(env.loginAt(a))).toBe(env.original);
      expect(await readFile(env.original, "utf8")).toBe(
        '{"synthetic-login":1}'
      );
      expect(
        (await readdir(path.dirname(env.loginAt(a)))).filter((name) =>
          name.endsWith(".link")
        )
      ).toEqual([]);
      // 다음 조직의 준비는 막히지 않는다.
      const b = crypto.randomUUID();
      await folders.within(
        env.provider.adapter.execute(await env.requestFor(b), control()),
        connection.limits.execute,
        "the run did not end"
      );
      expect(spawned).toHaveLength(1);
      expect((await env.dumps()).map((one) => one.HOME)).toEqual([
        env.organization(b),
      ]);
    },
    runnerMs([
      ...setupWaits,
      waitMs,
      connection.limits.execute,
      connection.limits.execute,
    ])
  );

  it.skipIf(noIsolation)(
    "does not start the container when cancelled while the run's own login file is being written, takes the grant back and deletes the run's folder",
    async () => {
      const env = await setup(connection);
      const a = crypto.randomUUID();
      // 그 시험의 실행 호출(대역이 불린 순간의 문맥) 안에서 실행 시도 폴더에 쓰는 첫 파일을 붙잡는다.
      const thisRun = { test: "own login file" };
      const held = holdAt(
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
      const attemptFile = await held.reached();
      expect(env.grants()).toHaveLength(1);
      // 살아 있는 권한은 경로 밖 요청에서 거절(403)될 뿐 권한 오류가 아니다.
      expect(await env.relayStatus(env.grants()[0]!)).toBe(403);
      cancel.abort();
      held.release();
      const result = await folders.within(
        running,
        connection.limits.execute,
        "the run did not end"
      );
      expect(result.stopReason).toBe("cancelled");
      expect(spawned).toEqual([]);
      expect(await env.relayStatus(env.grants()[0]!)).toBe(401);
      await expect(stat(path.dirname(attemptFile))).rejects.toThrow();
      // 조직 폴더에는 권한이 남지 않고, 원본은 그대로다.
      // 없으면 남은 것이 없다. 그 밖의 읽기 실패는 남았는지 모르는 것이라 드러낸다.
      const left = await orIfMissing(
        () => readFile(env.loginAt(a), "utf8"),
        hasErrorCode("ENOENT"),
        ""
      );
      expect(left).not.toContain(env.grants()[0]!);
      expect(await readFile(env.original, "utf8")).toBe(
        '{"synthetic-login":1}'
      );
      // 다음 조직의 준비는 막히지 않는다.
      await folders.within(
        env.provider.adapter.execute(
          await env.requestFor(crypto.randomUUID(), "container"),
          control()
        ),
        connection.limits.execute,
        "the run did not end"
      );
      // 정리의 docker 명령(rm·inspect)도 공용 실행으로 띄우므로, 실행 시도를 띄운 docker run만 센다.
      expect(spawned.filter((command) => command.includes("run"))).toHaveLength(
        1
      );
    },
    runnerMs([
      ...setupWaits,
      waitMs,
      connection.limits.execute,
      connection.limits.execute,
    ])
  );

  it.skipIf(noIsolation)(
    "runs an isolated attempt in the organization's product folder on a machine that cannot create links, with no connection folder, login folder or login in any mount",
    async () => {
      const env = await setup(connection);
      const refuse = { in: env.folder, code: "EPERM", refused: [] as string[] };
      refusal = refuse;
      const a = crypto.randomUUID();
      await folders.within(
        env.provider.adapter.execute(
          await env.requestFor(a, "container"),
          control()
        ),
        connection.limits.execute,
        "the run did not end"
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
    },
    runnerMs([...setupWaits, connection.limits.execute])
  );

  // #209: 중계는 이 컴퓨터의 실행이 읽는 연결의 로그인을 읽는다. 로그인을 원본 자리와 연결 폴더 자리 사이에서 옮기는 동안 온 요청은
  // 옮기기가 끝날 때까지 로그인을 읽지 않고 기다렸다가, 옮긴 자리의 로그인으로 간다. 옮기는 도중에 읽으면 되돌아오는 방향의 rename 두 번
  // 사이에서 두 자리 모두 비어 보인다(조사 E24). 그 실패가 나는지는 파일 입출력이 끝나는 때에 달려 있으므로, 시험은 실패 결과 대신
  // 중계가 로그인을 읽기 시작한 때와 옮기기가 끝난 때의 차례를 본다.
  /**
   * 중계에 모델 요청 하나를 보낸다. 중계가 요청을 넘겨받으면 `handed` 신호가 나고(이 시험의 소유자 신호, 시험은 보고하는 상한 안에서
   * 기다린다), 응답이 오면 `settled()`가 참이 된다.
   */
  const relayRequest = (env: Awaited<ReturnType<typeof setup>>) => {
    const { token } = env.relay.grant({
      signal: new AbortController().signal,
      organizationId: crypto.randomUUID(),
      runId: crypto.randomUUID(),
    });
    const handed = folders.signal();
    env.handed.onHanded = handed.fire;
    let settled = false;
    const answer = fetch(`${env.relayUrl}${connection.route}`, {
      method: "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
      },
      body: "{}",
      signal: AbortSignal.timeout(waitMs),
    });
    const done = () => {
      settled = true;
    };
    answer.then(done, done);
    return { handed, answer, settled: () => settled };
  };
  /** 로그인 자리 읽기를 시작한 차례를 `events`에 적는다. */
  const recordReads =
    (env: Awaited<ReturnType<typeof setup>>, events: string[]) =>
    (file: string) => {
      if (file === env.original) events.push("read original");
      if (file === env.connectionPlace) events.push("read connection place");
    };

  it(
    "holds a relay request that comes while the login is moved back to the login folder, between the two renames of the move as well, then sends it with that login",
    async () => {
      const env = await setup(connection);
      // 링크를 만들 수 없던 동안 원본은 연결 폴더 자리의 보통 파일로 옮겨져 있었다. 링크를 만들 수 있게 되면 격리를 끈 실행의 준비가
      // 그 파일을 원본 자리로 옮기고(첫 rename) 그 자리에 원본을 가리키는 링크를 둔다(둘째 rename).
      await rm(env.original, { force: true });
      await mkdir(path.dirname(env.connectionPlace), { recursive: true });
      await writeFile(env.connectionPlace, connection.login("moving-access"), {
        mode: 0o600,
      });
      const first = holdAt("rename", (file) => file === env.connectionPlace);
      // 첫 rename을 하면 이 시험의 소유자 신호가 난다.
      const firstMoved = folders.signal();
      const second = hold();
      const events: string[] = [];
      race = {
        afterRename(from, to) {
          // 첫 rename을 한 뒤 둘째 rename을 붙잡는다: 원본 자리에만 로그인이 있고 연결 자리는 비어 있다.
          if (from === env.connectionPlace) {
            firstMoved.fire();
            return second.held();
          }
          if (to === env.connectionPlace) events.push("moved");
          return undefined;
        },
        onRead: recordReads(env, events),
      };
      const running = awaitedLater(
        env.provider.adapter.execute(
          await env.requestFor(crypto.randomUUID()),
          control()
        )
      );
      await first.reached();
      const request = relayRequest(env);
      await request.handed.arrived(
        waitMs,
        "the relay did not take the request"
      );
      expect(request.settled()).toBe(false);
      first.release();
      await firstMoved.arrived(
        waitMs,
        "the first rename of the move did not happen"
      );
      // 두 rename 사이: 요청은 아직 끝나지 않았고 상류에도 가지 않았다.
      expect(request.settled()).toBe(false);
      expect(env.upstreamSeen).toEqual([]);
      second.release();
      const response = await request.answer;
      expect(response.status).toBe(200);
      expect(events).toEqual(["moved", "read original"]);
      expect(env.upstreamSeen).toEqual(["Bearer moving-access"]);
      expect(env.relay.failed()).toBe(false);
      await folders.within(
        running,
        connection.limits.execute,
        "the run did not end"
      );
      expect(await readlink(env.connectionPlace)).toBe(env.original);
      // 차례로 도는 보고하는 기다림: 준비(`setupWaits`), 첫 rename의 gate 도착, 중계의 넘겨받음, 첫 rename, 중계의 답(`waitMs` 넷).
    },
    runnerMs([
      ...setupWaits,
      connection.limits.execute,
      waitMs,
      waitMs,
      waitMs,
      waitMs,
    ])
  );

  it(
    "holds a relay request that comes while the login is moved to the connection folder when links become impossible, then sends it with that login",
    async () => {
      const env = await setup(connection);
      await writeFile(env.original, connection.login("moving-access"), {
        mode: 0o600,
      });
      const refuse = {
        in: env.folder,
        code: "ENOTSUP",
        refused: [] as string[],
      };
      refusal = refuse;
      const held = holdAt("rename", (file) => file === env.original);
      const events: string[] = [];
      race = {
        afterRename(from) {
          if (from === env.original) events.push("moved");
          return undefined;
        },
        onRead: recordReads(env, events),
      };
      const organizationId = crypto.randomUUID();
      const running = awaitedLater(
        env.provider.adapter.execute(
          await env.requestFor(organizationId),
          control()
        )
      );
      await held.reached();
      const request = relayRequest(env);
      await request.handed.arrived(
        waitMs,
        "the relay did not take the request"
      );
      // 옮기는 rename을 붙잡은 동안: 요청은 아직 끝나지 않았고 상류에도 가지 않았다.
      expect(request.settled()).toBe(false);
      expect(env.upstreamSeen).toEqual([]);
      held.release();
      const response = await request.answer;
      expect(response.status).toBe(200);
      expect(events).toEqual([
        "moved",
        "read original",
        "read connection place",
      ]);
      expect(env.upstreamSeen).toEqual(["Bearer moving-access"]);
      expect(env.relay.failed()).toBe(false);
      await folders.within(
        running,
        connection.limits.execute,
        "the run did not end"
      );
      // 거절은 연결 자리와 그 조직 자리에 링크를 만들려 할 때 났다.
      expect([...new Set(refuse.refused.map(path.dirname))]).toEqual([
        path.dirname(env.connectionPlace),
        path.dirname(env.loginAt(organizationId)),
      ]);
      expect((await lstat(env.connectionPlace)).isFile()).toBe(true);
      await expect(stat(env.original)).rejects.toThrow();
    },
    runnerMs([...setupWaits, waitMs, waitMs, connection.limits.execute])
  );

  it(
    "refuses an organization id that is not one before touching any login file",
    async () => {
      const env = await setup(connection);
      // 연결 폴더에 바로 있는 예전 로그인. 준비가 시작되면 원본으로 옮겨진다.
      const older = path.join(env.folder, ...connection.place);
      await mkdir(path.dirname(older), { recursive: true });
      await writeFile(older, '{"older":1}');
      const input = await env.requestFor(crypto.randomUUID());
      input.identity.organizationId = "../escape";
      const running = env.provider.adapter.execute(input, control());
      if (connection.invalidOrganization === "throws")
        expect(
          await runRefusal(running, connection.limits.execute)
        ).toMatchObject({
          message: expect.stringContaining("organization id must be a UUID"),
        });
      else
        expect(
          (
            await folders.within(
              running,
              connection.limits.execute,
              "the run did not end"
            )
          ).stopReason
        ).toBe("failed");
      expect(spawned).toEqual([]);
      expect((await lstat(older)).isFile()).toBe(true);
      expect(await readFile(older, "utf8")).toBe('{"older":1}');
      expect(await readFile(env.original, "utf8")).toBe(
        '{"synthetic-login":1}'
      );
    },
    runnerMs([...setupWaits, connection.limits.execute])
  );
});
