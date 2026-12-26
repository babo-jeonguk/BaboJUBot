import {
  lstat,
  mkdir,
  readdir,
  readFile,
  realpath,
  rm,
  symlink,
  stat,
  writeFile,
} from "node:fs/promises";
import {
  copyFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import {
  endLimitMs,
  folderHolds,
  OutputOpenAfterEnd,
  TreeLaunchRefused,
  reportAfter,
  readCommand,
} from "@babojubot/process";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import http from "node:http";
import net from "node:net";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  hasErrorCode,
  orIfMissing,
  type EgressRefusal,
  type ProviderConnection,
  type RunRequest,
} from "@babojubot/contracts";
import {
  beforeEach,
  describe,
  expect,
  it,
  vi,
  type MockInstance,
} from "vitest";
import { createClaudeProvider as unownedClaudeProvider } from "./claude.ts";
import {
  createCodexProvider as unownedCodexProvider,
  type CodexOptions,
} from "./codex.ts";
import { createOpenCodeProvider as unownedOpenCodeProvider } from "./opencode.ts";
import { createAntigravityProvider as unownedAntigravityProvider } from "./antigravity.ts";
import {
  ContainerLeaseFailure,
  DockerCommandFailure,
  DockerEngineRefusal,
  IsolationProbeUnreadable,
  containerRemoveMs,
  createDockerEnvironment,
  daemonCheckMs,
  isolationProbeMs,
  orphansRemoveMs,
  removeContainer,
  runDocker,
  type ContainerSettings,
} from "./container.ts";
import { callArming } from "@babojubot/process/call-arming";
import {
  acquireLifelines,
  type TieredLifelineWatch,
} from "@babojubot/process/lifelines";
import {
  type Acquiring,
  acquireListener,
  lifelineHolder,
  neverAborted,
  ownedTreeRun,
} from "@babojubot/process/test-cleanup";
import {
  entryState,
  insideFolder,
  manualClock,
  probeEnvironment,
  realPlace,
  stageTierMs,
  loggedDiagnostics,
} from "@babojubot/process/test-support";
import { relaySockets } from "./relay.ts";
import {
  required,
  attachedRelayHub,
  request,
  antigravityCallLimits,
  claudeCallLimits,
  codexCallLimits,
  openCodeCallLimits,
  containerCallLimits,
  stderrJsonLines,
} from "./test-support.ts";
import {
  failingConnectsDuring,
  failingRelayClosesDuring,
} from "./connect-failure-support.ts";
import {
  containerRunEndMs,
  containerRunUsersMs,
  dockerCommandEndMs,
} from "./process.ts";
import { startProcess } from "./start-process.ts";
import type { CredentialRelay } from "./credential-relay.ts";
import type { RelayHub } from "./relay.ts";
import {
  failureOf,
  ownedSpy,
  sameAs,
  testFolders,
  needs,
} from "@babojubot/process/testing";
import {
  providerOwnership,
  type CallLimits,
  type OwnedProvider,
} from "./test-folders.ts";
import {
  sharedFixturePoints,
  type FixturePoints,
} from "./fixture-points-support.ts";
import { slowPoint, stoodFor } from "./slow-program-support.ts";
import { pointsArgument } from "../../test-fixtures/fixture-point.ts";
import {
  sharedRelayHub,
  sharedRelayHubWithoutToolsEnd,
} from "./shared-relay-hub-support.ts";
import { cleanupList } from "./cleanup-list.ts";
import { callUsersEnded, usersEndedOf } from "./users-ended.ts";

/** 그 시험이 부른 호출의 문맥(`treeCalls`)에서만 갈음하고, 문맥 밖이면 실제로 돈다. */
type TreeStub = { result: () => unknown; ran: unknown[][] };
const treeCalls = callArming<TreeStub>();
vi.mock("@babojubot/process", async (importOriginal) => {
  const real = await importOriginal<typeof import("@babojubot/process")>();
  return {
    ...real,
    runTree: (...args: Parameters<typeof real.runTree>) => {
      const stub = treeCalls.current();
      if (!stub) return real.runTree(...args);
      stub.ran.push(args);
      return Promise.resolve(stub.result());
    },
  };
});
const refusedLaunch = new TreeLaunchRefused({
  code: "FOREIGN_MARKER",
  variable: "X",
  reason: "the marker is not ours",
});
const missingDocker = Object.assign(new Error("spawn docker ENOENT"), {
  code: "ENOENT",
});
/** 상한에 닿아 끈 명령은 끈 이유와 트리를 끝낸 신호를 함께 가질 수 있어, 둘 다 남는지 본다. */
const stoppedBySignal = () => ({
  started: true,
  code: null,
  signal: "SIGKILL",
  stdout: Buffer.alloc(0),
  stderr: Buffer.alloc(0),
  stopped: "limit",
});

// 가짜 docker(test-fixtures/fake-docker.mjs)는 받은 명령을 남기고, `run`이면 컨테이너 안 프로그램을 이 컴퓨터의 재생 프로그램으로 바꿔
// 컨테이너 환경 변수·작업 폴더로 돌린다.

/**
 * 권한 없는 Windows·링크를 모르는 파일 시스템처럼 링크 만들기를 거절한다. 비어 있으면 실제로 만든다.
 * handle을 거친 경로(`/proc/self/fd/<n>/…`)는 handle을 닫은 뒤에도 볼 수 있게 폴더의 실제 경로로 남긴다.
 */
let refusal: { in: string; code: string; refused: string[] } | undefined;
function refuseLinksIn(folder: string, code: string) {
  const refuse = { in: folder, code, refused: [] as string[] };
  refusal = refuse;
  return refuse;
}
/** 처음 거절된 차례다. 제품은 링크를 그 자리의 폴더에 임시 이름으로 먼저 만들므로 이름이 아닌 폴더로 본다. */
const refusedFolders = (refuse: { refused: string[] }) => [
  ...new Set(refuse.refused.map(path.dirname)),
];
/**
 * 공유 임시 폴더는 경로를 미리 알 수 없어, 그 시험이 부른 호출의 문맥에서 만든 폴더만 지우기를 잠긴 파일처럼(EBUSY) 계속 실패시킨다.
 * 그 폴더는 만들기 전에 무장의 폴더 정리에 등록되어(끝난 무장이면 만들지 않고 던진다) 그 정리가 지운다. 무장이 없으면 실제로 만들고 지운다.
 */
type LockFault = { made: string[]; failedAt: string[] };
const lockCalls = callArming<LockFault>();
/**
 * `beforeWal`은 `opencode.db-wal` 열기 바로 전, `beforeNameCheck`는 복사를 마친 뒤 `opencode.db` 이름을 `lstat`으로 볼 때 `run`을 한 번 부른다.
 * `missMain`은 그 경로의 다음 열기 한 번을 "없음"으로 실패시킨다(자리는 그대로 있다). 비어 있으면 그냥 연다·본다.
 * 제품은 확인한 폴더 handle을 거친 경로로 열므로 경로를 `insideFolder`로 맞춘다.
 */
const opening = vi.hoisted(() => ({
  beforeWal: undefined as
    undefined | { at: string; run: () => void; ran: boolean },
  beforeNameCheck: undefined as
    undefined | { at: string; run: () => void; ran: boolean },
  missMain: undefined as undefined | { at: string; missed: number },
}));
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    rm: (...args: Parameters<typeof actual.rm>) => {
      const fault = lockCalls.current();
      if (!fault?.made.includes(String(args[0]))) return actual.rm(...args);
      fault.failedAt.push(String(args[0]));
      return Promise.reject(
        Object.assign(new Error("EBUSY: resource busy or locked, rm"), {
          code: "EBUSY",
        })
      );
    },
    symlink: (...args: Parameters<typeof actual.symlink>) => {
      // 결함은 불린 순간 읽는다(기다리기 전).
      if (!refusal || !insideFolder(refusal.in, String(args[1])))
        return actual.symlink(...args);
      refusal.refused.push(realPlace(String(args[1])));
      return Promise.reject(
        Object.assign(new Error(`${refusal.code}: cannot link`), {
          code: refusal.code,
        })
      );
    },
    lstat: ((...args: Parameters<typeof actual.lstat>) => {
      const before = opening.beforeNameCheck;
      if (before && !before.ran && insideFolder(before.at, String(args[0]))) {
        before.ran = true;
        before.run();
      }
      return actual.lstat(...args);
    }) as typeof actual.lstat,
    open: (...args: Parameters<typeof actual.open>) => {
      const { missMain: miss, beforeWal: before } = opening;
      if (miss && miss.missed === 0 && insideFolder(miss.at, String(args[0]))) {
        miss.missed += 1;
        return Promise.reject(
          Object.assign(new Error("no such file"), { code: "ENOENT" })
        );
      }
      if (before && !before.ran && insideFolder(before.at, String(args[0]))) {
        before.ran = true;
        before.run();
      }
      return actual.open(...args);
    },
  };
});

vi.mock("./owned-folder.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./owned-folder.ts")>();
  type Options = Parameters<typeof actual.makeFolder>[0];
  return {
    ...actual,
    makeFolder: (options: Options) =>
      (options.name === "babojubot-attempt"
        ? lockCalls.acquire(
            (fault) => {
              const made = actual.makeFolder(options);
              fault.made.push(made.path);
              return made;
            },
            { removeFolders: (made) => [made.path] },
            "a folder the armed run made"
          )
        : undefined) ?? actual.makeFolder(options),
  };
});

/**
 * 격리 확인이 고장 난 중계(금지 목적지를 열어 주거나 다른 이유로 거부함)를 알아보는지 보려고 목적지 판정을 갈음한다.
 * 판정에는 그 시험만의 경로가 없어 그 시험이 부른 확인 호출(`policyCalls`)에 묶는다. 무장이 없으면 실제 판정이다.
 */
type PolicyFault = {
  decide: (
    host: string,
    port: number
  ) =>
    | { allowed: true; addresses: string[] }
    | { allowed: false; reason: EgressRefusal };
  decided: [string, number][];
};
const policyCalls = callArming<PolicyFault>();
// 중계가 목적지로 붙는 연결을 정한 오류로 실패시킨다. 정한 포트가 없으면 모든 연결이 진짜로 간다.
vi.mock("node:net", async (importOriginal) =>
  (await import("./connect-failure-support.ts")).failingNet(
    await importOriginal()
  )
);
// 같은 대역이 중계의 HTTP 서버를 만들어, 시험이 정한 닫기만 실패시킨다(`serverFaults`).
vi.mock("node:http", async (importOriginal) =>
  (await import("./connect-failure-support.ts")).failingHttp(
    await importOriginal(),
    await import("node:net")
  )
);
vi.mock("./egress-policy.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./egress-policy.ts")>();
  return {
    ...actual,
    decideDestination: (
      ...args: Parameters<typeof actual.decideDestination>
    ) => {
      const fault = policyCalls.current();
      if (!fault) return actual.decideDestination(...args);
      fault.decided.push([args[1], args[2]]);
      return Promise.resolve(fault.decide(args[1], args[2]));
    },
  };
});

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 컨테이너 시험 폴더가 만들어지기까지. */
    CONTAINER_FOLDER: Record<string, never>;
    /** 컨테이너 시험의 파일 읽기·쓰기·확인. */
    CONTAINER_IO: Record<string, never>;
    /** 컨테이너 시험이 격리 확인의 끝을 기다리는 단계. */
    CONTAINER_PROBE: Record<string, never>;
    /** 컨테이너 시험이 docker 명령의 끝을 기다리는 단계. */
    CONTAINER_DOCKER: Record<string, never>;
    /** 컨테이너 시험이 시험 시계의 타이머를 기다리는 단계. */
    CONTAINER_CLOCK: Record<string, never>;
    /** 가짜 docker의 지우기가 시험에 닿기까지. */
    CONTAINER_USERS_REMOVAL: Record<string, never>;
    /** 가짜 docker의 실행이 시작되기까지. */
    CONTAINER_USERS_START: Record<string, never>;
    /** 호출이 설비를 더 쓰지 않게 되기까지. */
    CONTAINER_USERS_ENDED: Record<string, never>;
    /** 이 컴퓨터의 실행이 조직 폴더에 로그인을 쓰는 자리에 닿기까지. */
    CONTAINER_LOGIN_COPY_HELD: Record<string, never>;
    /** 입력이 닫힌 프로그램이 `left:end` 지점에 닿기까지. */
    CONTAINER_LEFT_END: Record<string, never>;
    /** 맡긴 컨테이너 실행 시도가 끝나기까지. */
    CONTAINER_RUN_END: Record<string, never>;
    /** 실행 둘이 저마다 중계에 묻기까지. */
    CONTAINER_RELAY_ASKED: Record<string, never>;
    /** 모의 상류가 요청을 받거나 붙잡은 요청이 끊기기까지. */
    CONTAINER_UPSTREAM: Record<string, never>;
    /** 시험이 중계에 보낸 요청의 답 상태를 기다리기까지. */
    CONTAINER_RELAY_REQUEST: Record<string, never>;
  }
}

const folders = testFolders({ tier: "process" });
const relayHub = sharedRelayHub(folders);
const relayHubWithoutToolsEnd = sharedRelayHubWithoutToolsEnd(folders);
const fixturePoints = sharedFixturePoints(folders);
const providers = providerOwnership(folders);
let leftCount = 0;
/** 정리는 연결이 열려 있음을 본 직후에만 그 번호로 끄고(이미 끝났으면 신호하지 않는다) 닫힘을 기다린 뒤 폴더를 지운다. */
async function leftChild(lifelines: TieredLifelineWatch) {
  const folder = await folders.within(
    folders.make("babojubot-left-child-"),
    "CONTAINER_FOLDER"
  );
  const name = `left-child-${++leftCount}`;
  const held = lifelineHolder(
    lifelines,
    name,
    path.join(folder, "pid"),
    "console.log(JSON.stringify({ ready: true }));"
  );
  folders.own(held.end, "the child the program left");
  return { name, code: held.code };
}
const claudeLimits = containerCallLimits(claudeCallLimits);
const codexLimits = containerCallLimits(codexCallLimits);
const openCodeLimits = containerCallLimits(openCodeCallLimits);
const antigravityLimits = containerCallLimits(antigravityCallLimits);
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
// 시험마다 맨 먼저 맡겨 맨 나중에 놓으므로, 버려진 제품 호출과 실행 시도의 끝을 확인한 뒤에 대역 칸과 환경 변수를 되돌린다.
beforeEach(() => {
  folders.restore(() => {
    refusal = undefined;
    opening.beforeWal = undefined;
    opening.beforeNameCheck = undefined;
    opening.missMain = undefined;
    vi.unstubAllEnvs();
  }, "the doubles' reset");
});

/** 시험이 직접 하는 파일 일 하나. 끝나지 않으면 부른 줄에서 실패하고, 정리는 그 일이 끝난 뒤에 폴더를 지운다. */
const io = <T>(work: () => Promise<T>) => folders.step("CONTAINER_IO", work);
const readText = (file: string) => io(() => readFile(file, "utf8"));
/** 없는 상위 폴더까지 만들고 파일을 둔다. */
const putFixtureFile = (file: string, contents: string, mode?: number) =>
  io(async () => {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, contents, mode === undefined ? {} : { mode });
  });

type Call = {
  args: string[];
  env?: Record<string, string>;
  relayOpen?: boolean;
};
/** 가짜 docker가 받은 호출(받은 차례대로). 프로그램이 아직 아무것도 받지 않았으면 빈 목록이다. */
const dockerCalls = (state: string): Promise<Call[]> =>
  folders.step("CONTAINER_IO", async () =>
    (
      await orIfMissing(
        () => readFile(path.join(state, "calls.jsonl"), "utf8"),
        hasErrorCode("ENOENT"),
        ""
      )
    )
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as Call)
  );
const pointsFor = (state: string, p: FixturePoints) =>
  folders.step("CONTAINER_IO", () =>
    writeFile(
      path.join(state, "fixture-points.json"),
      JSON.stringify(p.address)
    )
  );
const image = "babojubot-runner-test";
/** 남은 로그인이 있어 시작하지 않은 실행 시도의 안내. */
const leftLogin = "로그인 기록이 남아 있어";
/**
 * 남은 로그인을 확인하지 못해 시작하지 않은 실행 시도의 안내: 공통 문장과 이유마다 다른 부분.
 * 확인하지 못한 것을 "남은 로그인"으로 접으면 판정은 같아도 사용자가 보는 이유가 틀린다.
 */
const unverifiedLogin = "남은 로그인을 확인하지 못했습니다";
const unverifiedBecause = {
  path: "링크나 폴더가 아닌 것이 있어",
  notRegular: "일반 파일이 아닌 것(링크·특수 파일)이 있어",
  unreadable: "로그인 기록을 읽지 못해",
  changed: "로그인 저장소가 확인 중에 바뀌어",
} as const;
/** 확인하지 못한 이유로 시작하지 않았는지 본다. 남은 로그인이라고 하지 않는다. */
function expectUnverified(
  error: string | null | undefined,
  because: keyof typeof unverifiedBecause
) {
  expect(error).toContain(unverifiedLogin);
  expect(error).toContain(unverifiedBecause[because]);
  expect(error).not.toContain(leftLogin);
}
const fixture = (name: string) => path.resolve("test-fixtures", name);
async function setup(programs: Record<string, string[]>, base = tmpdir()) {
  // 임시 폴더가 링크 뒤에 있으면(macOS) 그 실제 경로로 둔다. 링크 뒤 데이터 폴더는 container-mounts 시험이 본다.
  const made = await folders.within(
    folders.make("babojubot-container-", base),
    "CONTAINER_FOLDER"
  );
  const root = await folders.step("CONTAINER_IO", () => realpath(made));
  const state = path.join(root, "docker-state");
  const org = crypto.randomUUID(),
    self = crypto.randomUUID(),
    peer = crypto.randomUUID();
  const shared = path.join(root, "organizations", org, "shared");
  const personal = path.join(root, "organizations", org, "agents", self);
  const peerFolder = path.join(root, "organizations", org, "agents", peer);
  await folders.step("CONTAINER_IO", async () => {
    await mkdir(state);
    for (const folder of [shared, personal, peerFolder])
      await mkdir(folder, { recursive: true });
  });
  const container: ContainerSettings = {
    docker: [
      process.execPath,
      fixture("fake-docker.mjs"),
      state,
      JSON.stringify(programs),
    ],
    image,
    owner: "owner-test",
    relay: relayHub,
  };
  const isolated = (): RunRequest => {
    const input = request();
    input.identity.organizationId = org;
    input.identity.agentId = self;
    input.context.organization.id = org;
    return {
      ...input,
      execution: "container",
      workspace: {
        cwd: shared,
        organization: shared,
        personal,
        peers: [{ agentId: peer, path: peerFolder, access: "read" }],
      },
    };
  };
  const calls = () => dockerCalls(state);
  return {
    root,
    state,
    container,
    isolated,
    calls,
    shared,
    personal,
    peerFolder,
    org,
    self,
  };
}

/**
 * 출력을 함께 쥐는 자식 하나를 남기고 끝나는 컨테이너 프로그램. 자식은 끄라는 신호(SIGTERM)를 받을 때 중계가 아직 열려 있었는지 기록하고 끝나며,
 * 연결(`held`)을 쥔 뒤 준비 프레임을 낸다.
 * 프로그램은 첫 입력 줄에 끝나거나, 입력이 닫히면 시험의 `left:end` 지점이 `exit` gate를 열 때 끝난다.
 */
const leftBehind = (held: string) => {
  const points = JSON.stringify(
    pathToFileURL(fixture("fixture-point.ts")).href
  );
  return `
  const fs = require("node:fs"), path = require("node:path");
  const relay = JSON.parse(process.env.FAKE_DOCKER_MOUNTS).find((m) => m.target === "/run/babojubot").source;
  const record = JSON.stringify([process.argv[1], path.join(relay, "egress.sock")]);
  require("node:child_process").spawn(process.execPath, ["-e", \`
    const [log, egress] = \${record};
    process.on("SIGTERM", () => {
      require("node:fs").writeFileSync(log, require("node:fs").existsSync(egress) ? "relay open" : "relay closed");
      process.exit(0);
    });
    setInterval(() => {}, 1000);
  \` + ${JSON.stringify(held)}], { stdio: ["ignore", "inherit", "ignore"] });
  process.stdin.once("data", () => process.exit(0));
  // Cancelled: the input closes, and the program ends when the test lets it.
  process.stdin.on("end", async () => {
    const { enterFixturePoint } = await import(${points});
    await enterFixturePoint(JSON.parse(process.argv[2]), "left:end", "exit").released;
    process.exit(0);
  });
`;
};
/** 컨테이너 실행 시도는 지우기 전에 설비를 더 쓰지 않게 된다. */
const containerRunStages = {
  endMs: containerRunEndMs,
  usersMs: containerRunUsersMs,
};
const runCall = (calls: Call[]) => {
  const runs = calls.filter((c) => c.args.includes("run"));
  expect(runs).toHaveLength(1);
  return runs[0]!;
};
const valuesOf = (args: string[], flag: string) =>
  args.flatMap((arg, i) => (arg === flag ? [args[i + 1]!] : []));
const nameOf = (call: Call) => valuesOf(call.args, "--name")[0]!;
const removed = (calls: Call[], name: string) =>
  calls.some((c) => c.args.includes("rm") && c.args.includes(name));
const control = (signal = new AbortController().signal) => ({
  signal,
  emit: async () => {},
});

const replaying = (record: string) => [
  process.execPath,
  fixture("replay.mjs"),
  fixture(record),
];
const openCodeSimulator = [process.execPath, fixture("opencode-simulator.mjs")];

// 정리는 이 신호로 컨테이너 지우기를 기다리지 않고 그 호출이 쓰던 설비를 놓는다. 가짜 docker의 지우기는 시험이 놓아 줄 때까지 붙잡힌다.
type ContainerCallCase = {
  name: string;
  programs: Record<string, string[]>;
  create: (options: {
    dataDir: string;
    container: ContainerSettings;
  }) => ProviderConnection;
  limits: CallLimits;
};
describe("a call's users", needs("docker-isolation"), () => {
  it.each<ContainerCallCase>([
    {
      name: "Claude",
      programs: { claude: replaying("claude-finish.synthetic.json") },
      create: (options) => unownedClaudeProvider(options),
      limits: claudeLimits,
    },
    {
      name: "Codex (app-server)",
      programs: { codex: replaying("codex-finish.synthetic.json") },
      create: (options) => unownedCodexProvider(options),
      limits: codexLimits,
    },
    {
      name: "Codex (exec)",
      programs: { codex: replaying("codex-exec.synthetic.json") },
      create: (options) => unownedCodexProvider({ ...options, mode: "exec" }),
      limits: codexLimits,
    },
    {
      name: "OpenCode",
      programs: { opencode: openCodeSimulator },
      create: (options) =>
        unownedOpenCodeProvider({
          ...options,
          command: [openCodeSimulator[0]!, openCodeSimulator[1]!],
        }),
      limits: openCodeLimits,
    },
    {
      name: "Antigravity",
      programs: {
        agy: [process.execPath, fixture("antigravity-simulator.mjs")],
      },
      create: (options) => unownedAntigravityProvider(options),
      limits: antigravityLimits,
    },
  ])(
    "tells that the $name call stopped using its fixtures while its container's removal is still held",
    async ({ programs, create, limits }) => {
      const env = await setup(programs);
      const p = fixturePoints.scene();
      await pointsFor(env.state, p);
      const provider = create({ dataDir: env.root, container: env.container });
      const cancel = new AbortController();
      const callControl = control(cancel.signal);
      const call = folders.acquire(
        (stop) => {
          // 시험이 중간에 실패해도 정리가 호출을 멈춘다.
          stop.addEventListener(
            "abort",
            () => {
              cancel.abort();
            },
            { once: true }
          );
          return provider.adapter.execute(env.isolated(), callControl);
        },
        "ends by itself",
        "a provider call",
        { cancel: { endMs: limits.execute } }
      );
      const users = callUsersEnded(callControl)!;
      let usersEnded = false;
      const usersEnding = folders.observe(
        users.then(() => {
          usersEnded = true;
        }),
        "the call's users ended"
      );
      await Promise.all([
        folders.within(call, "PROVIDER_EXECUTE"),
        (async () => {
          await p.reached("docker:run", "CONTAINER_USERS_START", {
            endsWith: call,
          });
          expect(usersEnded).toBe(false);
          await p.reached("docker:rm", "CONTAINER_USERS_REMOVAL", {
            endsWith: call,
          });
          expect(callUsersEnded(callControl)).toBeDefined();
          // 정리가 하듯 호출을 멈춘다. 붙잡힌 지우기는 아직 끝나지 않았다.
          cancel.abort();
          await folders.wait(usersEnding, "CONTAINER_USERS_ENDED");
          p.release("rm");
        })(),
      ]);
    }
  );
});

describe("an isolated attempt", needs("docker-isolation"), () => {
  it("runs the provider in one container with only the allowed folders, no privileges and no GitHub login, then removes it", async () => {
    const env = await setup({
      claude: [
        process.execPath,
        fixture("replay.mjs"),
        fixture("claude-finish.synthetic.json"),
      ],
    });
    await folders.step("CONTAINER_IO", async () => {
      await mkdir(path.join(env.root, "providers/claude"), {
        recursive: true,
      });
      await writeFile(
        path.join(env.root, "providers/claude/setup-token"),
        "synthetic-login",
        { mode: 0o600 }
      );
    });
    vi.stubEnv("GH_TOKEN", "github-secret");
    vi.stubEnv("GITHUB_TOKEN", "github-secret");
    vi.stubEnv("BABOJUBOT_CLAUDE_PASS_ENV", "GH_TOKEN,GITHUB_TOKEN");
    // 이 컴퓨터의 프로그램 위치 설정은 컨테이너에서 쓰지 않는다. 컨테이너에는 이미지의 프로그램이 있다.
    vi.stubEnv("BABOJUBOT_CLAUDE_COMMAND", "/host/only/claude");
    const provider = createClaudeProvider({
      dataDir: env.root,
      container: env.container,
    });
    expect(provider.isolatable).toBe(true);

    const result = await folders.within(
      provider.adapter.execute(env.isolated(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");

    const calls = await env.calls();
    const run = runCall(calls);
    const args = run.args;
    // 그 조직의 제품 폴더. 로그인 토큰이 든 연결 폴더는 넣지 않는다.
    const home = path.join(env.root, "providers/claude/organizations", env.org);
    // Windows에는 uid가 없어 Docker Desktop이 정한 사용자로 돈다.
    expect(valuesOf(args, "--user")).toEqual(
      process.getuid && process.getgid
        ? [`${process.getuid()}:${process.getgid()}`]
        : []
    );
    expect(valuesOf(args, "--cap-drop")).toEqual(["ALL"]);
    expect(valuesOf(args, "--security-opt")).toContain("no-new-privileges");
    // 바깥과 조직 도구는 이 실행 시도의 중계 폴더(읽기만)로만 닿는다.
    expect(valuesOf(args, "--network")).toEqual(["none"]);
    expect(args).not.toContain("--publish");
    expect(args).not.toContain("--add-host");
    expect(args).not.toContain("--privileged");
    expect(valuesOf(args, "--workdir")).toEqual([env.shared]);
    // 서버 재시작 때 이 제품 폴더의 남은 컨테이너만 찾아 지우도록 표식을 단다.
    const labels = valuesOf(args, "--label");
    expect(labels).toContain("babojubot.owner=owner-test");
    expect(labels).toContainEqual(
      expect.stringMatching(/^babojubot\.run=[0-9a-f-]{36}$/)
    );
    const relayMount = valuesOf(args, "--mount").filter((m) =>
      m.includes("target=/run/babojubot,")
    );
    expect(relayMount).toEqual([
      expect.stringMatching(
        /^type=bind,source=.*babojubot-relay-[^,]+,target=\/run\/babojubot,readonly$/
      ),
    ]);
    expect(
      valuesOf(args, "--mount")
        .filter((m) => !relayMount.includes(m))
        .sort()
    ).toEqual(
      [
        `type=bind,source=${env.shared},target=${env.shared}`,
        `type=bind,source=${env.personal},target=${env.personal}`,
        `type=bind,source=${env.peerFolder},target=${env.peerFolder},readonly`,
        `type=bind,source=${home},target=${home}`,
        // 토큰이 든 이 실행 시도만의 파일 폴더(읽기만).
        `type=bind,source=${realPlace(path.dirname(valuesOf(args, "--mcp-config")[0]!))},target=${path.dirname(valuesOf(args, "--mcp-config")[0]!)},readonly`,
      ].sort()
    );
    expect(args.join(" ")).not.toMatch(/docker\.sock|--volume|-v /);
    expect(args[args.indexOf(image) + 1]).toBe("claude");
    // 비밀값은 명령줄에 싣지 않는다.
    expect(args.join(" ")).not.toMatch(
      /private-run-token|synthetic-login|github-secret/
    );
    // 연결의 로그인 대신 인증 중계 주소와 이 실행 시도의 권한만 있고, GitHub 로그인과 이 컴퓨터의 임시 폴더는 없다.
    // 공유 가상환경은 자동으로 쓰지 않고, 연구 명령이 고를 개인 폴더만 알려 준다.
    expect(run.env).toMatchObject({
      HOME: home,
      CLAUDE_CONFIG_DIR: path.join(home, "config"),
      ANTHROPIC_BASE_URL: "http://127.0.0.1:1/api/relay/claude",
      BABOJUBOT_PERSONAL: env.personal,
    });
    expect(run.env!.CLAUDE_CODE_OAUTH_TOKEN).toMatch(/^[\w-]{43}$/);
    expect(JSON.stringify(run.env)).not.toContain("synthetic-login");
    expect(run.env).not.toHaveProperty("BABOJUBOT_VENV");
    for (const name of [
      "GH_TOKEN",
      "GITHUB_TOKEN",
      "TMPDIR",
      "TMP",
      "TEMP",
      "PATH",
    ])
      expect(run.env).not.toHaveProperty(name);
    expect(removed(calls.slice(calls.indexOf(run) + 1), nameOf(run))).toBe(
      true
    );
  });

  it("keeps the run token file out of the product folder that every agent container of the organization shares", async () => {
    const env = await setup({
      claude: [
        process.execPath,
        fixture("replay.mjs"),
        fixture("claude-finish.synthetic.json"),
      ],
    });
    const provider = createClaudeProvider({
      dataDir: env.root,
      container: env.container,
    });
    const result = await folders.within(
      provider.adapter.execute(env.isolated(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
    const run = runCall(await env.calls());
    const home = path.join(env.root, "providers/claude");
    const config = valuesOf(run.args, "--mcp-config")[0]!;
    expect(folderHolds(home, config)).toBe(false);
    const attempt = path.dirname(config);
    expect(valuesOf(run.args, "--mount")).toContain(
      `type=bind,source=${realPlace(attempt)},target=${attempt},readonly`
    );
    expect(
      path.dirname(valuesOf(run.args, "--append-system-prompt-file")[0]!)
    ).toBe(attempt);
    // 끝나면 그 폴더를 지운다.
    expect(
      await folders.rejection(
        folders.acquire(
          () => readFile(config, "utf8"),
          "ends by itself",
          "the attempt config"
        ),
        "CONTAINER_IO"
      )
    ).toSatisfy(hasErrorCode("ENOENT"));
  });

  it("gives an isolated Antigravity run its organization tools token only through the ACP session, never through a file or the command line", async () => {
    const env = await setup({});
    const recording = path.join(env.root, "agy.json");
    await folders.step("CONTAINER_IO", () =>
      writeFile(
        recording,
        JSON.stringify({
          steps: [
            { input: { method: "initialize" } },
            {
              frame: {
                jsonrpc: "2.0",
                id: 1,
                result: { protocolVersion: 1 },
              },
            },
            {
              input: {
                method: "session/new",
                params: {
                  mcpServers: [
                    {
                      name: "organization",
                      headers: [
                        {
                          name: "Authorization",
                          value: "Bearer private-run-token",
                        },
                      ],
                    },
                  ],
                },
              },
            },
            { frame: { jsonrpc: "2.0", id: 2, result: { sessionId: "c1" } } },
            { input: { method: "session/prompt" } },
            {
              frame: {
                jsonrpc: "2.0",
                id: 3,
                result: { stopReason: "end_turn" },
              },
            },
            { inputEnd: true },
            { exit: 0 },
          ],
        })
      )
    );
    env.container.docker = [
      process.execPath,
      fixture("fake-docker.mjs"),
      env.container.docker[2]!,
      JSON.stringify({
        agy: [process.execPath, fixture("replay.mjs"), recording],
      }),
    ];
    const provider = createAntigravityProvider({
      dataDir: env.root,
      container: env.container,
    });
    const result = await folders.within(
      provider.adapter.execute(env.isolated(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
    const run = runCall(await env.calls());
    expect(JSON.stringify(run)).not.toContain("private-run-token");
    expect(
      await folders.rejection(
        folders.acquire(
          () => stat(path.join(env.shared, ".agents/mcp_config.json")),
          "ends by itself",
          "the antigravity config"
        ),
        "CONTAINER_IO"
      )
    ).toSatisfy(hasErrorCode("ENOENT"));
  });

  it("leaves a user's own Antigravity configuration in the workspace alone, and still runs in a container", async () => {
    const env = await setup({
      agy: [process.execPath, fixture("antigravity-simulator.mjs")],
    });
    const config = path.join(env.shared, ".agents/mcp_config.json");
    await folders.step("CONTAINER_IO", async () => {
      await mkdir(path.dirname(config));
      await writeFile(config, '{"user":"keep"}');
    });
    const provider = createAntigravityProvider({
      dataDir: env.root,
      container: env.container,
    });
    await folders.within(
      provider.adapter.execute(env.isolated(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(
      await folders.step("CONTAINER_IO", () => readFile(config, "utf8"))
    ).toBe('{"user":"keep"}');
    expect((await env.calls()).some((c) => c.args.includes("run"))).toBe(true);
  });

  it("removes the container as the last step of cancellation", async () => {
    const env = await setup({
      claude: [
        process.execPath,
        fixture("replay.mjs"),
        fixture("claude-cancel.synthetic.json"),
      ],
    });
    const provider = createClaudeProvider({
      dataDir: env.root,
      container: env.container,
    });
    const controller = new AbortController();
    const result = await folders.within(
      provider.adapter.execute(env.isolated(), {
        signal: controller.signal,
        emit: async () => controller.abort(),
      }),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("cancelled");
    const calls = await env.calls();
    expect(removed(calls, nameOf(runCall(calls)))).toBe(true);
  });

  it("takes the relay back before stopping what a finished program left running, even when that keeps its output open", async () => {
    const lifelines = await acquireLifelines(folders);
    const left = await leftChild(lifelines);
    const env = await setup({
      codex: [process.execPath, "-e", leftBehind(left.code)],
    });
    // The program shares the Docker program's output, so the child it leaves holds that output open after both end.
    await folders.step("CONTAINER_IO", () =>
      writeFile(path.join(env.state, "pass-output"), "")
    );
    const log = path.join(env.root, "relay-at-stop");
    const { run: started, finished } = providers.ownRunInStages(
      () =>
        startProcess({
          command: ["unused"],
          args: [log, JSON.stringify(fixturePoints.scene().address)],
          cwd: env.root,
          env: { PATH: process.env.PATH },
          container: {
            settings: env.container,
            mounts: [],
            labels: {},
            program: "codex",
            env: {},
            relay: { identity: { organizationId: env.org }, required: [] },
          },
          onFrame: async () => {
            started.write({ go: true });
          },
        }),
      containerRunStages
    );

    await folders.within(finished, "CONTAINER_RUN_END");
    expect(
      await folders.step("CONTAINER_IO", () => readFile(log, "utf8"))
    ).toBe("relay closed");
  });

  it("takes the relay back before stopping what a cancelled program left running, when the program ends before its stop timer", async () => {
    const lifelines = await acquireLifelines(folders);
    const left = await leftChild(lifelines);
    const env = await setup({
      codex: [process.execPath, "-e", leftBehind(left.code)],
    });
    await folders.step("CONTAINER_IO", () =>
      writeFile(path.join(env.state, "pass-output"), "")
    );
    const log = path.join(env.root, "relay-at-stop");
    // The stop timer (2 s after cancel) is on the test clock, so the program ends before it by state, not a race.
    // Once the program ends, the run takes the relay back and stops the tree at once; nothing waits on the clock.
    const clock = manualClock();
    const { run: started, finished } = providers.ownRunInStages(
      () =>
        startProcess({
          clock,
          command: ["unused"],
          args: [log, JSON.stringify(fixturePoints.scene().address)],
          cwd: env.root,
          env: { PATH: process.env.PATH },
          container: {
            settings: env.container,
            mounts: [],
            labels: {},
            program: "codex",
            env: {},
            relay: { identity: { organizationId: env.org }, required: [] },
          },
          onFrame: async () => {
            // Cancel: close the input. The stop timer would signal the group 2 s later.
            started.end();
          },
        }),
      containerRunStages,
      // 취소 뒤 끄기 타이머는 시험 시계 위라, 정리는 그 타이머까지 시계를 옮긴다.
      clock
    );

    await folders.step("CONTAINER_CLOCK", () => clock.whenScheduled(2_000));
    expect(clock.scheduled()).toEqual([2_000]);
    await fixturePoints.scene().reached("left:end", "CONTAINER_LEFT_END", {
      endsWith: finished,
    });
    clock.advance(1_500);
    // The program ends 1.5 s after the cancel, before the stop timer.
    fixturePoints.scene().release("exit");
    await folders.within(finished, "CONTAINER_RUN_END");
    expect(
      await folders.step("CONTAINER_IO", () => readFile(log, "utf8"))
    ).toBe("relay closed");
  });

  it("takes the relay back before removing the container, even when Docker cannot remove it", async () => {
    const env = await setup({
      claude: [
        process.execPath,
        fixture("replay.mjs"),
        fixture("claude-cancel.synthetic.json"),
      ],
    });
    await folders.step("CONTAINER_IO", () =>
      writeFile(path.join(env.state, "rm-fails"), "")
    );
    const provider = createClaudeProvider({
      dataDir: env.root,
      container: env.container,
    });
    const controller = new AbortController();
    const result = await folders.within(
      provider.adapter.execute(env.isolated(), {
        signal: controller.signal,
        emit: async () => controller.abort(),
      }),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("cancelled");
    const calls = await env.calls();
    const name = nameOf(runCall(calls));
    const removals = calls.filter(
      (c) => c.args.includes("rm") && c.args.includes(name)
    );
    expect(removals.length).toBeGreaterThan(0);
    expect(removals.map((c) => c.relayOpen)).toEqual(removals.map(() => false));

    // 남은 컨테이너가 실행 시도 폴더를 아직 쓴다. 중계 폴더는 중계를 닫으며 지웠다.
    const records = path.join(env.root, "providers", "claude", "processes");
    const names = await folders.step("CONTAINER_IO", () => readdir(records));
    const runs = names.filter((file) => file.endsWith(".json"));
    expect(runs).toHaveLength(1);
    const { folders: used } = JSON.parse(
      await folders.step("CONTAINER_IO", () =>
        readFile(path.join(records, runs[0]!), "utf8")
      )
    ) as { folders: string[] };
    expect(used).toHaveLength(2);
    expect(names.filter((file) => file.endsWith(".folder")).sort()).toEqual([
      `${used[0]}.folder`,
    ]);
  });

  it.each([
    ["Claude", createClaudeProvider, claudeLimits],
    ["Codex", createCodexProvider, codexLimits],
    ["OpenCode", createOpenCodeProvider, openCodeLimits],
    ["Antigravity", createAntigravityProvider, antigravityLimits],
  ] as const)(
    "never runs %s on this machine instead when no container settings exist",
    async (_name, create, _limits) => {
      const env = await setup({});
      const marker = path.join(env.root, "ran-on-this-machine");
      const provider = create({
        dataDir: env.root,
        // 이 컴퓨터에서 돌면 표시 파일을 남기는 프로그램이다.
        command: [
          process.execPath,
          "-e",
          `require("node:fs").writeFileSync(${JSON.stringify(marker)}, "")`,
        ],
      });
      expect(provider.isolatable).toBe(true);
      const result = await folders.within(
        provider.adapter.execute(env.isolated(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      expect(await env.calls()).toEqual([]);
      expect(
        await folders.rejection(
          folders.acquire(
            () => stat(marker),
            "ends by itself",
            "the marker file"
          ),
          "CONTAINER_IO"
        )
      ).toSatisfy(hasErrorCode("ENOENT"));
    }
  );

  it("keeps running on this machine when isolation is off", async () => {
    const env = await setup({});
    const provider = createClaudeProvider({
      dataDir: env.root,
      container: env.container,
      command: [
        process.execPath,
        fixture("replay.mjs"),
        fixture("claude-finish.synthetic.json"),
      ],
    });
    const input = env.isolated();
    delete input.execution;
    expect(
      (
        await folders.within(
          provider.adapter.execute(input, control()),
          "PROVIDER_EXECUTE"
        )
      ).stopReason
    ).toBe("completed");
    expect(await env.calls()).toEqual([]);
  });

  it("compacts a session in a container when isolation is on", async () => {
    const env = await setup({});
    const compact = path.join(env.root, "compact.json");
    await folders.step("CONTAINER_IO", () =>
      writeFile(
        compact,
        JSON.stringify({
          steps: [
            { input: { type: "user", message: { content: "/compact" } } },
            {
              frame: {
                type: "system",
                subtype: "init",
                session_id: "session-one",
              },
            },
            {
              frame: {
                type: "system",
                subtype: "compact_boundary",
                session_id: "session-one",
              },
            },
            {
              frame: {
                type: "result",
                subtype: "success",
                session_id: "session-one",
              },
            },
            { exit: 0 },
          ],
        })
      )
    );
    env.container.docker = [
      env.container.docker[0],
      ...env.container.docker.slice(1, 3),
      JSON.stringify({
        claude: [process.execPath, fixture("replay.mjs"), compact],
      }),
    ];
    const provider = createClaudeProvider({
      dataDir: env.root,
      container: env.container,
    });
    const result = await folders.within(
      required(provider.adapter, "precompact")(
        {
          session: {
            id: "session-one",
            launch: { instructions: "saved", cwd: env.shared, model: null },
          },
          access: request().access,
          execution: "container",
          organizationId: env.org,
        },
        new AbortController().signal
      ),
      "PROVIDER_EXECUTE"
    );
    expect(result.ok).toBe(true);
    const calls = await env.calls();
    const run = runCall(calls);
    expect(valuesOf(run.args, "--workdir")).toEqual([env.shared]);
    expect(run.env?.HOME).toBe(
      path.join(env.root, "providers/claude/organizations", env.org)
    );
    expect(removed(calls, nameOf(run))).toBe(true);
  });

  it("runs Codex in a container", async () => {
    const env = await setup({
      codex: [
        process.execPath,
        fixture("replay.mjs"),
        fixture("codex-finish.synthetic.json"),
      ],
    });
    const provider = createCodexProvider({
      dataDir: env.root,
      container: env.container,
    });
    expect(provider.isolatable).toBe(true);
    const result = await folders.within(
      provider.adapter.execute(env.isolated(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
    const calls = await env.calls();
    const run = runCall(calls);
    expect(run.args[run.args.indexOf(image) + 1]).toBe("codex");
    expect(valuesOf(run.args, "--workdir")).toEqual([env.shared]);
    expect(removed(calls, nameOf(run))).toBe(true);
  });

  // 진단은 운영자가 찾을 수 있게 연결과 실행 시도 ID를 담고, 파일 내용이나 토큰은 담지 않는다.
  it("keeps a finished Codex run's result and records an attempt folder it cannot remove", async () => {
    // 엿보기를 첫 획득보다 먼저 맡겨, 정리가 실행을 멈춘 뒤에 되돌린다.
    const logged = [
      ownedSpy(folders, () => vi.spyOn(console, "warn")).mockImplementation(
        () => {}
      ),
      ownedSpy(folders, () => vi.spyOn(console, "error")).mockImplementation(
        () => {}
      ),
    ];
    const env = await setup({
      codex: [
        process.execPath,
        fixture("replay.mjs"),
        fixture("codex-finish.synthetic.json"),
      ],
    });
    const provider = createCodexProvider({
      dataDir: env.root,
      container: env.container,
    });
    const input = env.isolated();
    // 실행 시도 폴더는 공유 임시 폴더에 무작위 이름으로 생겨 경로로 가를 수 없어, 지우기 실패를 이 시험이 부른 실행 시도에 묶는다.
    const fault: LockFault = { made: [], failedAt: [] };
    const result = await folders.within(
      lockCalls.run(
        fault,
        () => provider.adapter.execute(input, control()),
        folders
      ),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
    expect(fault.made).toHaveLength(1);
    expect([...new Set(fault.failedAt)]).toEqual(fault.made);
    const attempt = realPlace(fault.made[0]!);
    const sources = valuesOf(runCall(await env.calls()).args, "--mount").map(
      (mount) => /source=([^,]+)/.exec(mount)![1]!
    );
    expect(sources.filter((source) => insideFolder(attempt, source))).toEqual([
      path.join(attempt, "auth.json"),
    ]);
    const lines = logged.flatMap((spy) =>
      spy.mock.calls.map((call) => call.map(String).join(" "))
    );
    expect(loggedDiagnostics(logged.flatMap((spy) => spy.mock.calls))).toEqual([
      {
        event: "provider.attempt-folder-kept",
        fields: {
          connection: "codex",
          runId: input.identity.runId,
          kind: "attempt folder",
          folder: fault.made[0],
        },
        cause: "EBUSY",
      },
    ]);
    expect(lines.join("\n")).not.toContain(input.access.token);
  });

  it("controls OpenCode in a container with no network through connections the container offers to its relay", async () => {
    const env = await setup({
      opencode: [process.execPath, fixture("opencode-simulator.mjs")],
    });
    const provider = createOpenCodeProvider({
      dataDir: env.root,
      // 연결 폴더의 로그인을 읽는 이 컴퓨터의 프로그램도 가짜로 둔다.
      command: [process.execPath, fixture("opencode-simulator.mjs")],
      container: env.container,
    });
    expect(provider.isolatable).toBe(true);
    const result = await folders.within(
      provider.adapter.execute(env.isolated(), control()),
      "PROVIDER_EXECUTE"
    );
    expect(result.stopReason).toBe("completed");
    const calls = await env.calls();
    const run = runCall(calls);
    expect(run.args).not.toContain("--publish");
    expect(run.env).toMatchObject({ BABOJUBOT_INBOUND_PORT: "4096" });
    expect(run.args.slice(run.args.indexOf(image) + 1)).toEqual(
      expect.arrayContaining([
        "opencode",
        "serve",
        "--hostname",
        "0.0.0.0",
        "--port",
        "4096",
      ])
    );
    expect(removed(calls, nameOf(run))).toBe(true);
  });
});

describe(
  "an isolated attempt never receives the connection's login",
  needs("docker-isolation"),
  () => {
    it("copies no OpenCode login into the organization's product folder, and does not start over one left there", async () => {
      const env = await setup({
        opencode: [process.execPath, fixture("opencode-simulator.mjs")],
      });
      const connection = path.join(env.root, "providers/opencode");
      const login = {
        id: "cred_synthetic",
        integrationID: "opencode-go",
        label: "Go",
        active: true,
        value: { type: "key", key: "synthetic-key" },
      };
      await folders.step("CONTAINER_IO", async () => {
        await mkdir(path.join(connection, "data"), { recursive: true });
        await writeFile(
          path.join(connection, "data", "synthetic-credentials.json"),
          JSON.stringify([login])
        );
      });
      const provider = createOpenCodeProvider({
        dataDir: env.root,
        command: [process.execPath, fixture("opencode-simulator.mjs")],
        container: env.container,
      });
      const result = await folders.within(
        provider.adapter.execute(env.isolated(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("completed");
      const data = path.join(connection, "organizations", env.org, "data");
      expect(
        await folders.rejection(
          folders.acquire(
            () => stat(path.join(data, "synthetic-credentials.json")),
            "ends by itself",
            "the organization's copied login"
          ),
          "CONTAINER_IO"
        )
      ).toSatisfy(hasErrorCode("ENOENT"));
      await folders.step("CONTAINER_IO", () =>
        writeFile(
          path.join(data, "synthetic-credentials.json"),
          JSON.stringify([login])
        )
      );
      const refused = await folders.within(
        provider.adapter.execute(env.isolated(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(refused.stopReason).toBe("failed");
      expect(refused.error).toContain(leftLogin);
    });

    it("does not start an isolated OpenCode attempt over a login list it cannot read", async () => {
      const env = await setup({
        opencode: [process.execPath, fixture("opencode-simulator.mjs")],
      });
      const data = path.join(
        env.root,
        "providers/opencode/organizations",
        env.org,
        "data"
      );
      await folders.step("CONTAINER_IO", async () => {
        await mkdir(data, { recursive: true });
        await writeFile(
          path.join(data, "synthetic-credentials.json"),
          JSON.stringify({ id: "cred_synthetic" })
        );
      });
      const provider = createOpenCodeProvider({
        dataDir: env.root,
        command: [process.execPath, fixture("opencode-simulator.mjs")],
        container: env.container,
      });
      expect(
        await folders.within(
          provider.adapter.execute(env.isolated(), control()),
          "PROVIDER_EXECUTE"
        )
      ).toMatchObject({
        stopReason: "failed",
        error:
          "OpenCode가 보낸 응답을 읽을 수 없어 실행을 끝냈습니다. 다시 실행해 보고, 같은 일이 계속되면 OpenCode 판을 확인해 주세요.",
      });
    });

    it.each([
      ["Codex", "codex", createCodexProvider, ["auth.json"], codexLimits],
      [
        "Antigravity",
        "antigravity",
        createAntigravityProvider,
        [".gemini", "antigravity-cli", "antigravity-oauth-token"],
        antigravityLimits,
      ],
    ] as const)(
      "does not start %s over a login left as a file in the organization's product folder",
      async (_name, id, create, file, _limits) => {
        const env = await setup({});
        const target = path.join(
          env.root,
          "providers",
          id,
          "organizations",
          env.org,
          ...file
        );
        await folders.step("CONTAINER_IO", async () => {
          await mkdir(path.dirname(target), { recursive: true });
          await writeFile(target, "{}");
        });
        const provider = create({
          dataDir: env.root,
          container: env.container,
        });
        const result = await folders.within(
          provider.adapter.execute(env.isolated(), control()),
          "PROVIDER_EXECUTE"
        );
        expect(result.stopReason).toBe("failed");
        expect(result.error).toContain(leftLogin);
        expect(
          (await env.calls()).some((call) => call.args.includes("run"))
        ).toBe(false);
      }
    );

    it("does not start Antigravity over a file in place of a folder on the way to its login place, saying it could not check", async () => {
      const env = await setup({});
      const organization = path.join(
        env.root,
        "providers",
        "antigravity",
        "organizations",
        env.org
      );
      await folders.step("CONTAINER_IO", async () => {
        await mkdir(path.join(organization, ".gemini"), { recursive: true });
        await writeFile(
          path.join(organization, ".gemini", "antigravity-cli"),
          "not a folder"
        );
      });
      const provider = createAntigravityProvider({
        dataDir: env.root,
        container: env.container,
      });
      const result = await folders.within(
        provider.adapter.execute(env.isolated(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      expectUnverified(result.error, "path");
      expect(
        (await env.calls()).some((call) => call.args.includes("run"))
      ).toBe(false);
    });

    it.each([
      [
        "Codex",
        "codex",
        createCodexProvider,
        ["auth.json"],
        "auth.json",
        [process.execPath, "-e", ""],
        codexLimits,
      ],
      [
        "Antigravity",
        "antigravity",
        createAntigravityProvider,
        [".gemini", "antigravity-cli", "antigravity-oauth-token"],
        "antigravity-oauth-token",
        [process.execPath, fixture("antigravity-simulator.mjs")],
        antigravityLimits,
      ],
    ] as const)(
      "keeps a %s login that a run with isolation off set aside out of every folder a later isolated run of the organization mounts",
      async (_name, id, create, file, original, program, _limits) => {
        // 컨테이너 안 프로그램(`test-fixtures/mount-scan.ts`)이 붙인 자리를 실행 중에 모두 훑어 남은 로그인 내용이 든 파일을 기록한다.
        // 실행 시도의 임시 자리는 실행이 끝나면 지워져 끝난 뒤에는 볼 수 없다.
        // 기록 파일은 시험 폴더에 둔다. 폴더 정리는 프로바이더 호출이 돌아온 뒤에만 지우며, 호출의 반환은 그 프로그램의 끝을 확인하지 않는다.
        const scans = path.join(
          await folders.within(
            folders.make("babojubot-mount-scan-"),
            "CONTAINER_FOLDER"
          ),
          "scans.jsonl"
        );
        const scanner = [
          process.execPath,
          fixture("mount-scan.ts"),
          scans,
          "left-in-organization",
        ];
        const env = await setup({ codex: scanner, agy: scanner });
        const connection = path.join(env.root, "providers", id);
        const login = path.join(connection, "login", original);
        // 다른 판의 제품이나 컨테이너가 조직 제품 폴더의 로그인 자리에 남길 수 있는, 로그인 모양의 보통 파일.
        const left = path.join(connection, "organizations", env.org, ...file);
        await folders.step("CONTAINER_IO", async () => {
          await mkdir(path.dirname(login), { recursive: true });
          await writeFile(login, '{"real":1}');
          await mkdir(path.dirname(left), { recursive: true });
          await writeFile(
            left,
            JSON.stringify({ token: { access_token: "left-in-organization" } })
          );
        });
        const provider = create({
          dataDir: env.root,
          container: env.container,
          command: [...program],
        });
        await folders.within(
          provider.adapter.execute(
            { ...env.isolated(), execution: "host" },
            control()
          ),
          "PROVIDER_EXECUTE"
        );
        await folders.within(
          provider.adapter.execute(env.isolated(), control()),
          "PROVIDER_EXECUTE"
        );
        const sources = valuesOf(runCall(await env.calls()).args, "--mount")
          .map((spec) => /(?:^|,)source=([^,]+)/.exec(spec)?.[1])
          .filter((source): source is string => Boolean(source));
        expect(sources.length).toBeGreaterThan(0);
        // 격리 실행의 붙인 자리는 실행 중에 모두 훑었고, 남은 로그인 내용이 든 파일은 없다.
        expect(
          (
            await folders.step("CONTAINER_IO", () =>
              orIfMissing(
                () => readFile(scans, "utf8"),
                hasErrorCode("ENOENT"),
                ""
              )
            )
          )
            .split("\n")
            .filter(Boolean)
            .map((line) => JSON.parse(line) as unknown)
        ).toEqual([{ sources, holding: [] }]);
        // 치운 로그인은 버리지 않고 이 컴퓨터만 쓰는 연결 폴더에 남긴다.
        const kept = path.join(connection, "set-aside");
        const names = await folders.step("CONTAINER_IO", () => readdir(kept));
        expect(names).toHaveLength(1);
        expect(
          await folders.step("CONTAINER_IO", () =>
            readFile(path.join(kept, names[0]!), "utf8")
          )
        ).toContain("left-in-organization");
      }
    );

    it.each([
      [
        "Codex",
        "codex",
        createCodexProvider,
        ["auth.json"],
        "auth.json",
        codexLimits,
      ],
      [
        "Antigravity",
        "antigravity",
        createAntigravityProvider,
        [".gemini", "antigravity-cli", "antigravity-oauth-token"],
        "antigravity-oauth-token",
        antigravityLimits,
      ],
    ] as const)(
      "starts %s over the link to the connection's login this machine left, but not over a link to anywhere else",
      async (_name, id, create, file, original, _limits) => {
        const env = await setup({});
        const target = path.join(
          env.root,
          "providers",
          id,
          "organizations",
          env.org,
          ...file
        );
        await folders.step("CONTAINER_IO", async () => {
          await mkdir(path.dirname(target), { recursive: true });
          // 이 컴퓨터에서 돈 실행이 남긴 링크. 연결 폴더는 컨테이너에 없으므로 안에서는 비어 있다.
          await symlink(
            path.join(env.root, "providers", id, "login", original),
            target
          );
        });
        const provider = create({
          dataDir: env.root,
          container: env.container,
        });
        await folders.within(
          provider.adapter.execute(env.isolated(), control()),
          "PROVIDER_EXECUTE"
        );
        expect(
          (await env.calls()).some((call) => call.args.includes("run"))
        ).toBe(true);
        // 컨테이너에 들어가는 조직 폴더 안의 다른 파일을 가리키는 링크는 남은 로그인이다.
        await folders.step("CONTAINER_IO", async () => {
          await rm(target, { force: true });
          await symlink(path.join(path.dirname(target), "copy"), target);
        });
        const refused = await folders.within(
          provider.adapter.execute(env.isolated(), control()),
          "PROVIDER_EXECUTE"
        );
        expect(refused.stopReason).toBe("failed");
        expect(refused.error).toContain(leftLogin);
      }
    );
  }
);

/** 모의 상류와, 조직 도구 listener처럼 `/api/relay/<연결>` 아래를 중계에 넘기는 서버. 중계는 상류 주소를 받은 뒤 만든다. */
async function relayed(
  connectionId: string,
  connect: (upstream: string) => { handle: http.RequestListener },
  options: { hold?: boolean } = {}
) {
  const seen: http.IncomingHttpHeaders[] = [];
  const urls: string[] = [];
  /** 상류에서 끊긴 요청의 경로. `hold`면 상류는 답하지 않고 요청을 열어 둔다. */
  const closed: string[] = [];
  const firstRequest = folders.signal();
  const firstClose = folders.signal();
  let asked = 0;
  const secondAsk = folders.signal();
  // 서버마다 따로 소유자가 얻어 한 서버를 닫지 못해도 다른 서버를 닫는다. 이것을 쓰는 시험은 따로 닫지 않는다.
  const listen = async (handler: http.RequestListener, what: string) => {
    const server = await acquireListener(
      folders,
      () => http.createServer(handler),
      { port: 0, host: "127.0.0.1" },
      what
    );
    return `http://127.0.0.1:${(server.address() as net.AddressInfo).port}`;
  };
  const upstream = await listen((req, res) => {
    seen.push(req.headers);
    urls.push(req.url ?? "");
    firstRequest.fire();
    req.resume();
    if (options.hold) {
      res.on("close", () => {
        closed.push(req.url ?? "");
        firstClose.fire();
      });
      return;
    }
    res.writeHead(200, { "content-type": "application/json" });
    res.end("{}");
  }, "the mock upstream");
  const relay = connect(upstream);
  const tools = await listen((req, res) => {
    const prefix = `/api/relay/${connectionId}`;
    if (!req.url?.startsWith(prefix + "/")) {
      res.writeHead(404).end();
      return;
    }
    if (++asked === 2) secondAsk.fire();
    req.url = req.url.slice(prefix.length);
    relay.handle(req, res);
  }, "the organization tools listener");
  return {
    tools,
    seen,
    urls,
    closed,
    /** 상류가 첫 요청을 받은 때. */
    requested: firstRequest.arrived,
    /** 프로그램들이 중계에 두 번째로 물은 때. */
    askedTwice: secondAsk.arrived,
    /** 붙잡은 첫 요청이 상류에서 끊긴 때. */
    abandoned: firstClose.arrived,
  };
}

/** 시험이 중계에 직접 보낸 요청의 답 상태만 보고 본문은 버린다. */
const relayAnswer = (url: string, init: RequestInit) =>
  folders.step(
    "CONTAINER_RELAY_REQUEST",
    async (signal) => {
      const response = await fetch(url, { ...init, signal });
      await response.body?.cancel();
      return response.status;
    },
    { cancel: { endMs: stageTierMs.step } }
  );

describe(
  "an isolated Claude attempt through the credential relay",
  needs("docker-isolation"),
  () => {
    const relayProgram = {
      claude: [process.execPath, fixture("claude-relay.mjs")],
    };

    it("lets the program reach the model only through the relay, which puts the connection's login in place of the run's grant", async () => {
      const env = await setup(relayProgram);
      await putFixtureFile(
        path.join(env.root, "providers/claude/setup-token"),
        "synthetic-login",
        0o600
      );
      vi.stubEnv("ANTHROPIC_API_KEY", "api-key-secret");
      vi.stubEnv("BABOJUBOT_CLAUDE_PASS_ENV", "ANTHROPIC_API_KEY");
      let provider!: ReturnType<typeof createClaudeProvider>;
      const network = await relayed("claude", (upstream) => {
        provider = providerOwnership(folders).owning(
          unownedClaudeProvider,
          claudeLimits
        )({
          dataDir: env.root,
          container: env.container,
          relay: { upstream, verified: true },
        });
        return required(provider, "credentialRelay");
      });

      const input = env.isolated();
      input.access = { ...input.access, toolsBaseUrl: network.tools };
      const result = await folders.within(
        provider.adapter.execute(input, control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("completed");
      expect(network.seen).toHaveLength(1);
      expect(network.seen[0]!.authorization).toBe("Bearer synthetic-login");
      const run = runCall(await env.calls());
      expect(JSON.stringify(run)).not.toMatch(/synthetic-login|api-key-secret/);
      expect(run.env).not.toHaveProperty("ANTHROPIC_API_KEY");
      // 실행 시도가 끝나면 그 권한은 거둬진다.
      expect(
        await relayAnswer(`${network.tools}/api/relay/claude/v1/messages`, {
          method: "POST",
          headers: {
            authorization: `Bearer ${run.env!.CLAUDE_CODE_OAUTH_TOKEN}`,
          },
        })
      ).toBe(401);
      expect(network.seen).toHaveLength(1);
    });

    it("ends the run as failed with the reason when the relay cannot read the login, and the program's own retries never reach the model", async () => {
      const env = await setup(relayProgram);
      let provider!: ReturnType<typeof createClaudeProvider>;
      const network = await relayed("claude", (upstream) => {
        provider = providerOwnership(folders).owning(
          unownedClaudeProvider,
          claudeLimits
        )({
          dataDir: env.root,
          container: env.container,
          relay: { upstream, verified: true },
        });
        return required(provider, "credentialRelay");
      });

      const input = env.isolated();
      input.access = { ...input.access, toolsBaseUrl: network.tools };
      const result = await folders.within(
        provider.adapter.execute(input, control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      expect(result.error).toContain("인증 중계");
      expect(network.seen).toHaveLength(0);
      expect(required(provider, "credentialRelay").failed()).toBe(true);
      // 복구 전에는 새 실행 시도도 시작하지 않는다.
      const again = await folders.within(
        provider.adapter.execute(env.isolated(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(again.stopReason).toBe("failed");
      expect(
        (await env.calls()).filter((call) => call.args.includes("run"))
      ).toHaveLength(1);
    });

    it.each([
      [
        "a login left in the organization's product folder",
        async (config: string) => {
          await folders.step("CONTAINER_IO", async () => {
            await mkdir(config, { recursive: true });
            await writeFile(path.join(config, ".credentials.json"), "{}");
          });
        },
        undefined,
      ],
      // 로그인 폴더 자리가 폴더가 아니면(일반 파일·FIFO) 그 안을 확인할 수 없다. 남은 로그인이 아니라 확인하지 못한 것이다.
      [
        "a file in place of the organization's login folder",
        async (config: string) => {
          await folders.step("CONTAINER_IO", async () => {
            await mkdir(path.dirname(config), { recursive: true });
            await writeFile(config, "not a folder");
          });
        },
        "path",
      ],
      [
        "a FIFO in place of the organization's login folder",
        async (config: string) => {
          await folders.step("CONTAINER_IO", () =>
            mkdir(path.dirname(config), { recursive: true })
          );
          expect(
            await ownedTreeRun(
              folders,
              {
                command: ["mkfifo"],
                args: [config],
                cwd: process.cwd(),
                env: process.env,
                limitMs: stageTierMs.step,
              },
              "the fifo"
            )
          ).toEqual({ code: 0, signal: null, stdout: "", stderr: "" });
        },
        "path",
      ],
    ] as const)("does not start over %s", async (_case, leave, because) => {
      const env = await setup(relayProgram);
      await leave(
        path.join(env.root, "providers/claude/organizations", env.org, "config")
      );
      const provider = createClaudeProvider({
        dataDir: env.root,
        container: env.container,
        relay: { verified: true },
      });
      const result = await folders.within(
        provider.adapter.execute(env.isolated(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      if (because) expectUnverified(result.error, because);
      else expect(result.error).toContain(leftLogin);
      expect(await env.calls()).toEqual([]);
    });
  }
);

describe(
  "an isolated Codex attempt through the credential relay",
  needs("docker-isolation"),
  () => {
    const relayProgram = {
      codex: [process.execPath, fixture("codex-relay.mjs")],
    };
    /** 연결의 로그인 원본(합성 값). 실제 Codex의 ChatGPT 로그인 파일 형식이다. */
    const realLogin = {
      tokens: {
        id_token: "real-id-token",
        access_token: "real-access-token",
        refresh_token: "real-refresh-token",
        account_id: "real-account",
      },
      last_refresh: new Date().toISOString(),
    };
    async function codexSetup(
      login: string | null = JSON.stringify(realLogin),
      command?: [string, ...string[]],
      limits: Pick<CodexOptions, "timeouts" | "clock"> = {},
      program: string[] = relayProgram.codex
    ) {
      const env = await setup({ codex: program });
      const loginFolder = path.join(env.root, "providers/codex/login");
      if (login === null)
        await io(() => mkdir(loginFolder, { recursive: true }));
      else
        await putFixtureFile(path.join(loginFolder, "auth.json"), login, 0o600);
      let provider!: ReturnType<typeof createCodexProvider>;
      const network = await relayed("codex", (upstream) => {
        provider = providerOwnership(folders).owning(
          unownedCodexProvider,
          codexLimits
        )({
          dataDir: env.root,
          container: env.container,
          relay: { upstream, verified: true },
          // 격리를 끈 실행과 로그인 갱신은 이 컴퓨터의 프로그램으로 돈다.
          command: command ?? [
            process.execPath,
            fixture("replay.mjs"),
            fixture("codex-finish.synthetic.json"),
          ],
          ...limits,
        });
        return required(provider, "credentialRelay");
      });
      const organization = path.join(
        env.root,
        "providers/codex/organizations",
        env.org
      );
      const input = () => {
        const request = env.isolated();
        request.access = { ...request.access, toolsBaseUrl: network.tools };
        return request;
      };
      type Seen = {
        login: { tokens: Record<string, string>; [key: string]: unknown };
        args: string[];
        refreshUrl: string | null;
      };
      /** 프로그램들이 본 로그인·인수·갱신 주소(실행 시도마다 한 줄). */
      const seenAll = async () =>
        (await readText(path.join(organization, "seen-auth.jsonl")))
          .trim()
          .split("\n")
          .map((line) => JSON.parse(line) as Seen);
      const seen = async () => (await seenAll()).at(-1)!;
      return {
        env,
        network,
        provider: () => provider,
        input,
        seen,
        seenAll,
        organization,
        loginFolder,
      };
    }

    it("lets the program reach the model only through the relay, which puts the connection's access token and account in place of the run's grant", async () => {
      const t = await codexSetup();

      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("completed");
      expect(t.network.urls).toEqual(["/responses"]);
      expect(t.network.seen[0]!.authorization).toBe("Bearer real-access-token");
      expect(t.network.seen[0]!["chatgpt-account-id"]).toBe("real-account");
      const seen = await t.seen();
      const grant = seen.login.tokens.access_token!;
      expect(grant).not.toBe("real-access-token");
      expect(seen.login.tokens.refresh_token ?? "").toBe("");
      expect(seen.login.tokens.account_id).toBeUndefined();
      expect(JSON.stringify(seen)).not.toMatch(
        /real-access-token|real-refresh-token|real-account|real-id-token/
      );
      // 모델 통신과 ChatGPT 보조 요청은 중계 주소로, 갱신은 중계 안의 허용하지 않은 경로로 간다.
      const relayBase = `${t.network.tools}/api/relay/codex`;
      expect(seen.args.join(" ")).toContain(`base_url="${relayBase}"`);
      expect(seen.args.join(" ")).toContain(
        `chatgpt_base_url="${relayBase}/backend-api/"`
      );
      expect(seen.refreshUrl).toBe(`${relayBase}/oauth/token`);
      const run = runCall(await t.env.calls());
      expect(JSON.stringify(run)).not.toMatch(
        /real-access-token|real-refresh-token|real-id-token/
      );
      // 조직 폴더는 그 조직의 모든 컨테이너에 들어가므로 권한 값 없는 자리 표시만 두고, 권한이 든 파일은 이 컨테이너에만 그 위에 읽기로 붙인다.
      const loginAt = path.join(t.organization, "auth.json");
      const mount = valuesOf(run.args, "--mount").find((spec) =>
        spec.includes(`target=${loginAt},`)
      );
      expect(mount).toMatch(/,readonly$/);
      const source = /source=([^,]+)/.exec(mount!)![1]!;
      expect(source).not.toContain(t.organization);
      expect(entryState(source)).toBe("absent");
      expect(await readText(loginAt)).not.toContain(grant);
      // 실행 시도가 끝나면 권한을 거둔다.
      expect(
        await relayAnswer(`${relayBase}/responses`, {
          method: "POST",
          headers: { authorization: `Bearer ${grant}` },
        })
      ).toBe(401);
      expect(t.network.urls).toHaveLength(1);
    });

    it.each([
      ["a request goes unanswered", "--never-start-thread"],
      ["the program dies while a request waits", "--die-on-thread"],
    ])(
      "when %s, the run fails and returns only after the grant is refused, its own folder deleted and the container removed",
      async (_case, flag) => {
        const t = await codexSetup(
          undefined,
          undefined,
          { timeouts: { request: 2_000 } },
          [process.execPath, fixture("codex-relay.mjs"), flag]
        );

        const result = await folders.within(
          t.provider().adapter.execute(t.input(), control()),
          "PROVIDER_EXECUTE"
        );
        expect(result.stopReason).toBe("failed");
        const calls = await t.env.calls();
        const run = runCall(calls);
        expect(removed(calls, nameOf(run))).toBe(true);
        const mount = valuesOf(run.args, "--mount").find((spec) =>
          spec.includes(`target=${path.join(t.organization, "auth.json")},`)
        );
        expect(entryState(/source=([^,]+)/.exec(mount!)![1]!)).toBe("absent");
        const grant = (await t.seen()).login.tokens.access_token!;
        expect(
          await relayAnswer(`${t.network.tools}/api/relay/codex/responses`, {
            method: "POST",
            headers: { authorization: `Bearer ${grant}` },
          })
        ).toBe(401);
        expect(t.network.urls).toHaveLength(0);
      }
    );

    it("ends the run as failed with the reason when the relay cannot read the login, and the program's own retries never reach the model", async () => {
      const t = await codexSetup(null);

      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      expect(result.error).toContain("인증 중계");
      expect(t.network.urls).toHaveLength(0);
      expect(required(t.provider(), "credentialRelay").failed()).toBe(true);
      // 복구 전에는 새 실행 시도도 시작하지 않는다.
      const again = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(again.stopReason).toBe("failed");
      expect(
        (await t.env.calls()).filter((call) => call.args.includes("run"))
      ).toHaveLength(1);
    });

    it("replaces the link to the connection's login this machine left without writing through it, and starts again over the placeholder it left", async () => {
      const t = await codexSetup();

      const original = path.join(t.loginFolder, "auth.json");
      const before = await readText(original);
      await io(async () => {
        await mkdir(t.organization, { recursive: true });
        await symlink(original, path.join(t.organization, "auth.json"));
      });
      const first = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(first.stopReason).toBe("completed");
      expect(await readText(original)).toBe(before);
      const second = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(second.stopReason).toBe("completed");
      expect(await readText(original)).toBe(before);
      expect(t.network.urls).toHaveLength(2);
    });

    it("gives two runs of one organization at the same time each its own grant", async () => {
      const t = await codexSetup();

      const results = await Promise.all(
        [1, 2].map(() =>
          folders.within(
            t.provider().adapter.execute(t.input(), control()),
            "PROVIDER_EXECUTE"
          )
        )
      );
      expect(results.map((result) => result.stopReason)).toEqual([
        "completed",
        "completed",
      ]);
      const grants = (await t.seenAll()).map(
        (record) => record.login.tokens.access_token
      );
      expect(grants).toHaveLength(2);
      expect(new Set(grants).size).toBe(2);
      expect(t.network.urls).toEqual(["/responses", "/responses"]);
    });

    it("a run with isolation off does not take the placeholder as the connection's login", async () => {
      const t = await codexSetup();

      const original = path.join(t.loginFolder, "auth.json");
      const before = await readText(original);
      expect(
        (
          await folders.within(
            t.provider().adapter.execute(t.input(), control()),
            "PROVIDER_EXECUTE"
          )
        ).stopReason
      ).toBe("completed");
      const host = t.input();
      delete host.execution;
      expect(
        (
          await folders.within(
            t.provider().adapter.execute(host, control()),
            "PROVIDER_EXECUTE"
          )
        ).stopReason
      ).toBe("completed");
      expect(await readText(original)).toBe(before);
      expect(await readText(path.join(t.organization, "auth.json"))).toBe(
        before
      );
    });

    /** Codex의 접근 토큰처럼 만료 시각이 든 JWT 모양 값. */
    const jwt = (claims: Record<string, unknown>) =>
      [{ alg: "none" }, claims]
        .map((part) => Buffer.from(JSON.stringify(part)).toString("base64url"))
        .join(".") + ".sig";
    const expiringLogin = () =>
      JSON.stringify({
        tokens: {
          ...realLogin.tokens,
          access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 60 }),
        },
        last_refresh: new Date(Date.now() - 86_400_000).toISOString(),
      });
    async function refreshSetup(
      mode: "ok" | "slow" | "fail" | "fail-once" | "silent" | "exit" | "stall",
      limits?: Pick<CodexOptions, "timeouts" | "clock">
    ) {
      const points = fixturePoints.scene();
      const made = await folders.within(
        folders.make("babojubot-refresh-"),
        "CONTAINER_FOLDER"
      );
      const log = path.join(await io(() => realpath(made)), "refreshes.log");
      const t = await codexSetup(
        expiringLogin(),
        [
          process.execPath,
          fixture("codex-refresh.mjs"),
          log,
          mode,
          pointsArgument(points.address),
        ],
        limits
      );
      // 처음 갱신 전에는 기록 파일이 없다.
      const refreshes = async () =>
        (
          await io(() =>
            orIfMissing(() => readFile(log, "utf8"), hasErrorCode("ENOENT"), "")
          )
        )
          .split("\n")
          .filter(Boolean).length;
      return { ...t, points, refreshes };
    }

    it("refreshes a login about to expire once on this machine, before sending the model request with the new access token", async () => {
      const t = await refreshSetup("ok");

      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("completed");
      expect(await t.refreshes()).toBe(1);
      const login = JSON.parse(
        await readText(path.join(t.loginFolder, "auth.json"))
      ) as { tokens: Record<string, string> };
      expect(login.tokens.refresh_token).toBe("rotated-refresh-1");
      expect(t.network.seen[0]!.authorization).toBe(
        `Bearer ${login.tokens.access_token}`
      );
      // 컨테이너는 새 로그인도 보지 못한다.
      expect(JSON.stringify(await t.seen())).not.toContain(
        login.tokens.access_token
      );
    });

    it("refreshes once when two runs need the expiring login at the same time", async () => {
      const t = await refreshSetup("slow");

      const runs = [1, 2].map(() =>
        t.provider().adapter.execute(t.input(), control())
      );
      // 앞의 갱신을 붙든 채 둘째 실행의 모델 요청까지 중계에 닿게 한다.
      await t.points.reached(slowPoint, "SLOW_PROGRAM_REACHED", {
        endsWith: runs[0]!,
      });
      await folders.wait(t.network.askedTwice, "CONTAINER_RELAY_ASKED", {
        unless: runs[1]!,
      });
      t.points.release(slowPoint);
      const results = await Promise.all(
        runs.map((run) => folders.within(run, "PROVIDER_EXECUTE"))
      );
      expect(results.map((result) => result.stopReason)).toEqual([
        "completed",
        "completed",
      ]);
      expect(await t.refreshes()).toBe(1);
      expect(t.network.seen).toHaveLength(2);
      expect(t.network.seen[0]!.authorization).toBe(
        t.network.seen[1]!.authorization
      );
    });

    it("fails the run and the connection when the refresh fails, and nothing reaches the model", async () => {
      const warned = ownedSpy(folders, () =>
        vi.spyOn(console, "warn")
      ).mockImplementation(() => {});
      const t = await refreshSetup("fail");

      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      expect(result.error).toContain("인증 중계");
      expect(required(t.provider(), "credentialRelay").failed()).toBe(true);
      expect(t.network.urls).toHaveLength(0);
      const again = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(again.stopReason).toBe("failed");
      expect(t.network.urls).toHaveLength(0);
      expect(loggedDiagnostics(warned.mock.calls)).toEqual([
        { event: "codex.login-refresh-failed", cause: "REQUEST_REJECTED" },
        {
          event: "credential-relay.credential-unread",
          cause: "LOGIN_STILL_NEEDS_REFRESH",
        },
        { event: "provider.program-exited", fields: { exitCode: 1 } },
        // 둘째 실행은 끊긴 연결이라 프로그램을 띄우기 전에 거절된다.
        {
          event: "provider.relay-grant-refused",
          fields: { connectionId: "codex" },
          cause: "CREDENTIAL_GRANT_REFUSED",
        },
      ]);
    });

    it.each([
      ["goes unanswered", "silent", { timeouts: { refresh: 500 } }],
      ["ends with the program", "exit", undefined],
    ] as const)(
      "fails the run, and starts no model turn, when the refresh %s",
      async (_case, mode, limits) => {
        const t = await refreshSetup(mode, limits);

        const result = await folders.within(
          t.provider().adapter.execute(t.input(), control()),
          "PROVIDER_EXECUTE"
        );
        expect(result.stopReason).toBe("failed");
        expect(result.error).toContain("인증 중계");
        expect(await t.refreshes()).toBe(0);
        expect(t.network.urls).toHaveLength(0);
      }
    );

    it("fails the run, and starts no model turn, when the refresh takes longer in all than its one limit, though each step is within it", async () => {
      const clock = manualClock();
      const t = await refreshSetup("stall", {
        timeouts: { refresh: 1_000 },
        clock,
      });

      const running = t.provider().adapter.execute(t.input(), control());
      await stoodFor(t.points, "refresh:initialize", clock, running, 700);
      t.points.release("refresh:initialize");
      await t.points.reached("refresh:account", "SLOW_PROGRAM_REACHED", {
        endsWith: running,
      });
      clock.advance(700);
      const result = await folders.within(running, "PROVIDER_EXECUTE");
      expect(result.stopReason).toBe("failed");
      expect(result.error).toContain("인증 중계");
      expect(await t.refreshes()).toBe(0);
      expect(t.network.urls).toHaveLength(0);
    });

    it("refreshes again after a failed refresh once the relay is checked again", async () => {
      const t = await refreshSetup("fail-once");

      const first = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(first.stopReason).toBe("failed");
      expect(required(t.provider(), "credentialRelay").failed()).toBe(true);
      // Checking the relay again reads the login, which runs a new refresh instead of reusing the failed one.
      await required(t.provider(), "credentialRelay").recover();
      expect(await t.refreshes()).toBe(1);
      expect(required(t.provider(), "credentialRelay").failed()).toBe(false);
      const again = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(again.stopReason).toBe("completed");
      expect(await t.refreshes()).toBe(1);
    });

    it("does not refresh a login that is not about to expire", async () => {
      const t = await refreshSetup("ok");

      await io(() =>
        writeFile(
          path.join(t.loginFolder, "auth.json"),
          JSON.stringify({
            ...realLogin,
            tokens: {
              ...realLogin.tokens,
              access_token: jwt({ exp: Math.floor(Date.now() / 1000) + 3600 }),
            },
          })
        )
      );
      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("completed");
      expect(await t.refreshes()).toBe(0);
    });

    it("does not start over a real-looking login left in the organization's product folder", async () => {
      const t = await codexSetup();

      await putFixtureFile(
        path.join(t.organization, "auth.json"),
        JSON.stringify({ ...realLogin, tokens: { ...realLogin.tokens } })
      );
      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      expect(result.error).toContain(leftLogin);
      expect(await t.env.calls()).toEqual([]);
      expect(t.network.urls).toHaveLength(0);
    });
  }
);

describe(
  "an isolated OpenCode attempt through the credential relay",
  needs("docker-isolation"),
  () => {
    const relayProgram = {
      opencode: [
        process.execPath,
        fixture("opencode-simulator.mjs"),
        "--relay",
      ],
    };
    /** OpenCode 2.2.6의 로그인 저장소(`<XDG_DATA_HOME>/opencode/opencode.db`의 `credential` 표)를 합성한다. */
    async function storeLogins(
      dataHome: string,
      rows: { integration: string; value: unknown }[]
    ) {
      await io(() =>
        mkdir(path.join(dataHome, "opencode"), { recursive: true })
      );
      const db = new DatabaseSync(
        path.join(dataHome, "opencode", "opencode.db")
      );
      db.exec(
        "create table credential (id text primary key, integration_id text, label text not null, value text not null, connector_id text, method_id text, active integer, time_created integer, time_updated integer)"
      );
      for (const [n, row] of rows.entries())
        db.prepare(
          "insert into credential (id, integration_id, label, value, active) values (?, ?, ?, ?, 1)"
        ).run(`cred_${n}`, row.integration, "Go", JSON.stringify(row.value));
      db.close();
    }
    async function openCodeSetup(login = true, hold = false) {
      const env = await setup(relayProgram);
      const connection = path.join(env.root, "providers/opencode");
      if (login)
        await storeLogins(path.join(connection, "data"), [
          {
            integration: "opencode-go",
            value: { type: "key", key: "real-go-key" },
          },
        ]);
      let provider!: ReturnType<typeof createOpenCodeProvider>;
      const network = await relayed(
        "opencode",
        (upstream) => {
          provider = providerOwnership(folders).owning(
            unownedOpenCodeProvider,
            openCodeLimits
          )({
            dataDir: env.root,
            command: [process.execPath, fixture("opencode-simulator.mjs")],
            container: env.container,
            relay: { upstream, verified: true },
          });
          return required(provider, "credentialRelay");
        },
        { hold }
      );
      const input = (model?: string) => {
        const request = env.isolated();
        request.access = { ...request.access, toolsBaseUrl: network.tools };
        if (model) request.model = model;
        return request;
      };
      const organization = path.join(connection, "organizations", env.org);
      return { env, network, provider: () => provider, input, organization };
    }

    it("sends the free model through the relay with the public key only, as today", async () => {
      const t = await openCodeSetup();

      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("completed");
      expect(t.network.urls).toEqual(["/openai/v1/responses"]);
      expect(t.network.seen[0]!.authorization).toBe("Bearer public");
      expect(t.network.seen[0]!["x-api-key"]).toBeUndefined();
    });

    it.each([
      [
        "an OpenAI-protocol",
        "opencode-go/glm-5.3",
        "/go/openai/v1/chat/completions",
        "authorization",
        "Bearer real-go-key",
      ],
      [
        "an Anthropic-protocol",
        "opencode-go/qwen3.8-flash",
        "/go/anthropic/v1/messages",
        "x-api-key",
        "real-go-key",
      ],
    ])(
      "sends %s Go model through the relay, which puts the connection's Go key in place of the run's grant",
      async (_family, model, upstreamPath, header, value) => {
        const t = await openCodeSetup();

        const result = await folders.within(
          t.provider().adapter.execute(t.input(model), control()),
          "PROVIDER_EXECUTE"
        );
        expect(result.stopReason).toBe("completed");
        expect(t.network.urls).toEqual([upstreamPath]);
        expect(t.network.seen[0]![header]).toBe(value);
        const run = runCall(await t.env.calls());
        expect(JSON.stringify(run)).not.toContain("real-go-key");
        // 조직의 제품 폴더에는 로그인을 옮기지 않는다.
        expect(
          entryState(
            path.join(t.organization, "data", "opencode", "opencode.db")
          )
        ).toBe("absent");
      }
    );

    it.each([
      [
        "a login stored in the organization's database",
        async (data: string) =>
          storeLogins(data, [
            { integration: "opencode-go", value: { type: "key", key: "left" } },
          ]),
        undefined,
      ],
      [
        "a legacy login file",
        async (data: string) => {
          await putFixtureFile(path.join(data, "opencode", "auth.json"), "{}");
        },
        undefined,
      ],
      // 읽을 수 없는 저장소(데이터베이스가 아닌 내용)는 행을 셀 수 없다. 남은 로그인이 아니라 확인하지 못한 것이다.
      [
        "a store that is not a database",
        async (data: string) => {
          await putFixtureFile(
            path.join(data, "opencode", "opencode.db"),
            "not a database"
          );
        },
        "unreadable",
      ],
      // 조직 제품 폴더는 같은 조직의 컨테이너가 쓸 수 있다. FIFO를 경로로 열면 쓰는 쪽이 나타날 때까지 열기가 끝나지 않고,
      // 데이터베이스 도구의 열기는 동기라 서버 전체가 멈춘다.
      [
        "a FIFO in place of the organization's database",
        async (data: string) => {
          await folders.step("CONTAINER_IO", () =>
            mkdir(path.join(data, "opencode"), { recursive: true })
          );
          expect(
            await ownedTreeRun(
              folders,
              {
                command: ["mkfifo"],
                args: [path.join(data, "opencode", "opencode.db")],
                cwd: process.cwd(),
                env: process.env,
                limitMs: stageTierMs.step,
              },
              "the fifo"
            )
          ).toEqual({ code: 0, signal: null, stdout: "", stderr: "" });
        },
        "notRegular",
      ],
      // 로그인 폴더 자리가 폴더가 아니면(FIFO·일반 파일) 그 안을 확인할 수 없다. 없는 것도 남은 것도 아니다.
      [
        "a FIFO in place of the organization's login folder",
        async (data: string) => {
          await folders.step("CONTAINER_IO", () =>
            mkdir(data, { recursive: true })
          );
          expect(
            await ownedTreeRun(
              folders,
              {
                command: ["mkfifo"],
                args: [path.join(data, "opencode")],
                cwd: process.cwd(),
                env: process.env,
                limitMs: stageTierMs.step,
              },
              "the fifo"
            )
          ).toEqual({ code: 0, signal: null, stdout: "", stderr: "" });
        },
        "path",
      ],
      [
        "a file in place of the organization's login folder",
        async (data: string) => {
          await putFixtureFile(path.join(data, "opencode"), "not a folder");
        },
        "path",
      ],
      // 로그인 폴더 자리의 링크를 따라가면 조직 폴더 밖(여기서는 로그인이 없는 데이터베이스)을 보고 통과시킨다.
      [
        "a link in place of the organization's login folder",
        async (data: string) => {
          const elsewhere = `${data}-elsewhere`;
          await storeLogins(elsewhere, []);
          await io(async () => {
            await mkdir(data, { recursive: true });
            await symlink(
              path.join(elsewhere, "opencode"),
              path.join(data, "opencode")
            );
          });
        },
        "path",
      ],
    ] as const)(
      "does not start a container over %s left in the organization's product folder",
      async (_case, leave, because) => {
        const t = await openCodeSetup();

        await leave(path.join(t.organization, "data"));
        const result = await folders.within(
          t
            .provider()
            .adapter.execute(t.input("opencode-go/glm-5.3"), control()),
          "PROVIDER_EXECUTE"
        );
        expect(result.stopReason).toBe("failed");
        if (because) expectUnverified(result.error, because);
        else expect(result.error).toContain(leftLogin);
        expect(await t.env.calls()).toEqual([]);
        expect(t.network.urls).toHaveLength(0);
      }
    );

    // 서버는 저장소를 경로로 열지 않고 DB와 WAL을 차례로 복사해 사본을 연다. 그 사이 체크포인트가 WAL에만 있던 로그인 행을
    // DB로 옮기고 WAL을 비우면, 사본은 옛 DB와 빈 WAL이 되어 정상적으로 열리면서 행을 0개로 센다.
    // 그런 사본은 원본의 어느 한 때와도 같지 않으므로 남은 로그인이 없다고 볼 근거가 되지 못한다.
    it("does not start a container when the organization's database moved a login from its log into the database while it was being copied", async () => {
      const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
      const t = await openCodeSetup();
      const store = path.join(t.organization, "data", "opencode");
      await io(() => mkdir(store, { recursive: true }));
      const db = folders.acquire(
        () => new DatabaseSync(path.join(store, "opencode.db")),
        async (opened) => opened.close(),
        "the organization's test database"
      );
      db.exec("PRAGMA journal_mode=WAL");
      db.exec("PRAGMA wal_autocheckpoint=0");
      db.exec(
        "create table credential (id text primary key, integration_id text, label text not null, value text not null, active integer)"
      );
      db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
      // 로그인 행은 WAL에만 있다.
      db.prepare(
        "insert into credential (id, integration_id, label, value, active) values (?, ?, ?, ?, 1)"
      ).run("cred_left", "opencode-go", "Go", JSON.stringify({ key: "x" }));
      const beforeWal = {
        at: path.join(store, "opencode.db-wal"),
        run: () => db.exec("PRAGMA wal_checkpoint(TRUNCATE)"),
        ran: false,
      };
      opening.beforeWal = beforeWal;
      warned.mockClear().mockImplementation(() => {});

      const result = await folders.within(
        t.provider().adapter.execute(t.input("opencode-go/glm-5.3"), control()),
        "PROVIDER_EXECUTE"
      );
      expect(beforeWal.ran).toBe(true);
      expect(result.stopReason).toBe("failed");
      expectUnverified(result.error, "changed");
      expect(loggedDiagnostics(warned.mock.calls)).toEqual([
        { event: "opencode.login-store-changed" },
      ]);
      expect(await t.env.calls()).toEqual([]);
      expect(t.network.urls).toHaveLength(0);
    });

    // 저장소를 열 때는 없었는데 바로 뒤에는 있으면 그 사이 자리가 바뀐 것이다. 일반 파일이 아닌 것과 다른 까닭이다.
    it("does not start a container when the organization's database changed place while it was opened, saying it changed", async () => {
      const t = await openCodeSetup();
      await storeLogins(path.join(t.organization, "data"), []);
      const miss = {
        at: path.join(t.organization, "data", "opencode", "opencode.db"),
        missed: 0,
      };
      opening.missMain = miss;
      const result = await folders.within(
        t.provider().adapter.execute(t.input("opencode-go/glm-5.3"), control()),
        "PROVIDER_EXECUTE"
      );
      expect(miss.missed).toBe(1);
      expect(result.stopReason).toBe("failed");
      expectUnverified(result.error, "changed");
      expect(await t.env.calls()).toEqual([]);
    });

    // 복사한 handle의 내용이 그대로여도, 그 사이 그 이름에 다른 저장소가 들어왔으면 읽은 것은 지금 그 이름의 저장소가 아니다.
    it("does not start a container when another store with a login took the database's name while it was being copied", async () => {
      const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
      const t = await openCodeSetup();
      const data = path.join(t.organization, "data");
      await storeLogins(data, []);
      const replacement = path.join(t.organization, "replacement");
      await storeLogins(replacement, [
        { integration: "opencode-go", value: { type: "key", key: "left" } },
      ]);
      const beforeWal = {
        at: path.join(data, "opencode", "opencode.db-wal"),
        run: () =>
          renameSync(
            path.join(replacement, "opencode", "opencode.db"),
            path.join(data, "opencode", "opencode.db")
          ),
        ran: false,
      };
      opening.beforeWal = beforeWal;
      warned.mockClear().mockImplementation(() => {});

      const result = await folders.within(
        t.provider().adapter.execute(t.input("opencode-go/glm-5.3"), control()),
        "PROVIDER_EXECUTE"
      );
      expect(beforeWal.ran).toBe(true);
      expect(result.stopReason).toBe("failed");
      expectUnverified(result.error, "changed");
      expect(await t.env.calls()).toEqual([]);
      expect(t.network.urls).toHaveLength(0);
    });

    // WAL 쪽도 같다: 읽은 DB·WAL 짝이 지금 그 이름의 저장소가 아니면 확인 중에 바뀐 것으로 막는다.
    it.each([
      [
        "its log was replaced by another file with the same content",
        true,
        (wal: string) => {
          copyFileSync(wal, `${wal}.new`);
          renameSync(`${wal}.new`, wal);
        },
      ],
      [
        "a log appeared after it found none",
        false,
        (wal: string) => writeFileSync(wal, ""),
      ],
      ["its log disappeared", true, (wal: string) => unlinkSync(wal)],
    ] as const)(
      "does not start a container when %s while the organization's database was being copied",
      async (_case, withLog, change) => {
        const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
        const t = await openCodeSetup();
        const store = path.join(t.organization, "data", "opencode");
        await io(() => mkdir(store, { recursive: true }));
        const db = folders.acquire(
          () => new DatabaseSync(path.join(store, "opencode.db")),
          async (opened) => opened.close(),
          "the organization's test database"
        );
        db.exec(
          withLog
            ? "PRAGMA journal_mode=WAL; PRAGMA wal_autocheckpoint=0"
            : "PRAGMA journal_mode=DELETE"
        );
        db.exec(
          "create table credential (id text primary key, integration_id text, label text not null, value text not null, active integer)"
        );
        const wal = path.join(store, "opencode.db-wal");
        expect(statSync(wal, { throwIfNoEntry: false }) !== undefined).toBe(
          withLog
        );
        const beforeNameCheck = {
          at: path.join(store, "opencode.db"),
          run: () => change(wal),
          ran: false,
        };
        opening.beforeNameCheck = beforeNameCheck;
        warned.mockClear().mockImplementation(() => {});

        const result = await folders.within(
          t
            .provider()
            .adapter.execute(t.input("opencode-go/glm-5.3"), control()),
          "PROVIDER_EXECUTE"
        );
        expect(beforeNameCheck.ran).toBe(true);
        expect(result.stopReason).toBe("failed");
        expectUnverified(result.error, "changed");
        expect(loggedDiagnostics(warned.mock.calls)).toEqual([
          { event: "opencode.login-store-changed" },
        ]);
        expect(await t.env.calls()).toEqual([]);
      }
    );

    it("copies no connection login into the organization's product folder while an isolated run of the organization is still going, even after isolation is turned off", async () => {
      const t = await openCodeSetup(true, true);

      // 이 컴퓨터의 실행이 조직 폴더로 옮겨 가는 연결의 로그인(시뮬레이터 저장소).
      await io(() =>
        writeFile(
          path.join(
            t.env.root,
            "providers/opencode/data/synthetic-credentials.json"
          ),
          JSON.stringify([
            {
              id: "cred_synthetic",
              integrationID: "opencode-go",
              label: "Go",
              active: true,
              value: { type: "key", key: "synthetic-key" },
            },
          ])
        )
      );
      const cancel = new AbortController();
      const isolated = t
        .provider()
        .adapter.execute(t.input(), control(cancel.signal));
      // 격리 실행의 컨테이너가 조직 제품 폴더를 넣은 채 모델 응답을 기다린다.
      await folders.wait(t.network.requested, "CONTAINER_UPSTREAM");
      expect(t.network.urls).toHaveLength(1);
      // 그 사이 사용자가 격리를 끄고, 같은 조직의 다음 실행이 이 컴퓨터에서 돈다.
      const base = t.input();
      const host = await folders.within(
        t.provider().adapter.execute(
          {
            ...base,
            execution: "host",
            identity: { ...base.identity, runId: crypto.randomUUID() },
          },
          control()
        ),
        "PROVIDER_EXECUTE"
      );
      expect(host.stopReason).toBe("completed");
      expect(
        entryState(
          path.join(t.organization, "data", "synthetic-credentials.json")
        )
      ).toBe("absent");
      cancel.abort();
      expect(
        (await folders.within(isolated, "PROVIDER_EXECUTE")).stopReason
      ).toBe("cancelled");
    });

    it("starts no container for an isolated run while a run with isolation off is still copying the login into the organization, and refuses once the copy has landed", async () => {
      const t = await openCodeSetup();

      await io(() =>
        writeFile(
          path.join(
            t.env.root,
            "providers/opencode/data/synthetic-credentials.json"
          ),
          JSON.stringify([
            {
              id: "cred_synthetic",
              integrationID: "opencode-go",
              label: "Go",
              active: true,
              value: { type: "key", key: "synthetic-key" },
            },
          ])
        )
      );
      // 이 컴퓨터의 실행이 조직 폴더에 로그인을 쓰는 지점에서 기다리게 한다.
      const data = path.join(t.organization, "data");
      await io(() => mkdir(data, { recursive: true }));
      const p = fixturePoints.scene();
      await io(() =>
        writeFile(
          path.join(data, "fixture-points.json"),
          JSON.stringify(p.address)
        )
      );
      const base = t.input();
      const host = t.provider().adapter.execute(
        {
          ...base,
          execution: "host",
          identity: { ...base.identity, runId: crypto.randomUUID() },
        },
        control()
      );
      await p.reached("opencode:credential", "CONTAINER_LOGIN_COPY_HELD", {
        endsWith: host,
      });
      // 옮기기가 끝나지 않은 동안 같은 조직의 격리 실행이 시작해, 옮기기를 기다린다고 알린 자리에서 멈춘다.
      // 처음 알린 진행 문구만 담고 신호를 낸다.
      const waitingForCopy = folders.signal();
      let waitedFor: string | undefined;
      const isolated = t.provider().adapter.execute(t.input(), {
        signal: new AbortController().signal,
        emit: async (activity: unknown) => {
          const { type, text } = activity as {
            type: string;
            text?: string;
          };
          if (type === "progress" && text) {
            waitedFor ??= text;
            waitingForCopy.fire();
          }
        },
      });
      await folders.wait(waitingForCopy.arrived, "CONTAINER_IO");
      expect(waitedFor).toBe(
        "로그인 정보를 옮기는 중이라 끝날 때까지 기다립니다."
      );
      expect(
        (await t.env.calls()).some((call) => call.args.includes("run"))
      ).toBe(false);
      p.release("credential");
      expect((await folders.within(host, "PROVIDER_EXECUTE")).stopReason).toBe(
        "completed"
      );
      const refused = await folders.within(isolated, "PROVIDER_EXECUTE");
      expect(refused.stopReason).toBe("failed");
      expect(refused.error).toContain(leftLogin);
      expect(t.network.urls).toHaveLength(0);
    });

    it("ends the run as failed with the reason when the relay cannot read the Go login", async () => {
      const t = await openCodeSetup(false);

      const result = await folders.within(
        t.provider().adapter.execute(t.input("opencode-go/glm-5.3"), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      expect(result.error).toContain("인증 중계");
      expect(required(t.provider(), "credentialRelay").failed()).toBe(true);
      expect(t.network.urls).toHaveLength(0);
    });
  }
);

describe(
  "an isolated Antigravity attempt through the credential relay",
  needs("docker-isolation"),
  () => {
    const simulator = [process.execPath, fixture("antigravity-simulator.mjs")];
    /** 연결의 로그인 원본(합성 값). 키링 없는 agy의 로그인 파일 형식이다. */
    const realLogin = (fields: Record<string, unknown> = {}) => ({
      token: {
        access_token: "real-agy-access",
        token_type: "Bearer",
        refresh_token: "real-agy-refresh",
        expiry: new Date(Date.now() + 3_600_000).toISOString(),
      },
      auth_method: "consumer",
      ...fields,
    });
    async function agySetup(login: unknown = realLogin()) {
      const env = await setup({ agy: simulator });
      const loginFolder = path.join(env.root, "providers/antigravity/login");
      const original = path.join(loginFolder, "antigravity-oauth-token");
      if (login === null)
        await io(() => mkdir(loginFolder, { recursive: true }));
      else await putFixtureFile(original, JSON.stringify(login), 0o600);
      let provider!: ReturnType<typeof createAntigravityProvider>;
      const network = await relayed("antigravity", (upstream) => {
        provider = providerOwnership(folders).owning(
          unownedAntigravityProvider,
          antigravityLimits
        )({
          dataDir: env.root,
          container: env.container,
          relay: { upstream, verified: true },
          // 격리를 끈 실행과 로그인 갱신(`agy models`)은 이 컴퓨터의 프로그램으로 돈다.
          command: [process.execPath, fixture("antigravity-simulator.mjs")],
        });
        return required(provider, "credentialRelay");
      });
      const organization = path.join(
        env.root,
        "providers/antigravity/organizations",
        env.org
      );
      const loginAt = path.join(
        organization,
        ".gemini/antigravity-cli/antigravity-oauth-token"
      );
      const input = () => {
        const request = env.isolated();
        request.access = { ...request.access, toolsBaseUrl: network.tools };
        return request;
      };
      return {
        env,
        network,
        provider: () => provider,
        input,
        original,
        loginAt,
      };
    }

    it("lets the program reach the model only through the relay, which puts the connection's access token in place of the run's grant", async () => {
      const t = await agySetup();

      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("completed");
      expect(t.network.urls).toEqual([
        "/v1internal:streamGenerateContent?alt=sse",
      ]);
      expect(t.network.seen[0]!.authorization).toBe("Bearer real-agy-access");
      const run = runCall(await t.env.calls());
      expect(JSON.stringify(run)).not.toMatch(
        /real-agy-access|real-agy-refresh/
      );
      expect(run.env?.CLOUD_CODE_URL).toBe(
        `${t.network.tools}/api/relay/antigravity`
      );
      // 권한이 든 로그인 파일은 이 실행 시도 전용 폴더에 있고 이 컨테이너에만 로그인 자리 위에 읽기로 들어간다.
      const mount = valuesOf(run.args, "--mount").find((spec) =>
        spec.includes(`target=${t.loginAt},`)
      );
      expect(mount).toMatch(/,readonly$/);
      expect(entryState(/source=([^,]+)/.exec(mount!)![1]!)).toBe("absent");
      // 조직 폴더에는 권한 없는 자리 표시만 남는다.
      const placeholder = JSON.parse(await readText(t.loginAt)) as {
        token: Record<string, string>;
      };
      expect(placeholder.token.access_token).toBe("");
      expect(placeholder.token.refresh_token).toBeUndefined();
    });

    it("ends the run as failed with the reason when the relay cannot read the login", async () => {
      const t = await agySetup(null);

      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("failed");
      expect(result.error).toContain("인증 중계");
      expect(required(t.provider(), "credentialRelay").failed()).toBe(true);
      expect(t.network.urls).toHaveLength(0);
    });

    it("refreshes a login about to expire with agy on this machine before the relay uses it", async () => {
      const t = await agySetup(
        realLogin({
          expired: true,
          token: {
            access_token: "old-agy-access",
            token_type: "Bearer",
            refresh_token: "real-agy-refresh",
            expiry: new Date(Date.now() - 60_000).toISOString(),
          },
        })
      );

      const result = await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      expect(result.stopReason).toBe("completed");
      const login = JSON.parse(await readText(t.original)) as {
        token: Record<string, string>;
        refreshed: number;
      };
      expect(login.refreshed).toBe(1);
      expect(login.token.access_token).not.toBe("old-agy-access");
      expect(t.network.seen[0]!.authorization).toBe(
        `Bearer ${login.token.access_token}`
      );
    });

    it("a run with isolation off does not take the placeholder as the connection's login", async () => {
      const t = await agySetup();

      const before = await readText(t.original);
      await folders.within(
        t.provider().adapter.execute(t.input(), control()),
        "PROVIDER_EXECUTE"
      );
      const host = t.input();
      delete host.execution;
      await folders.within(
        t.provider().adapter.execute(host, control()),
        "PROVIDER_EXECUTE"
      );
      expect(await readText(t.original)).toBe(before);
      expect(await readText(t.loginAt)).toBe(before);
    });
  }
);

describe(
  "connections behind the credential relay",
  needs("docker-isolation"),
  () => {
    const connections = {
      claude: {
        program: "claude-relay.mjs",
        async login(root: string) {
          await putFixtureFile(
            path.join(root, "providers/claude/setup-token"),
            "real-claude-token"
          );
        },
        create: unownedClaudeProvider,
        limits: claudeLimits,
      },
      codex: {
        program: "codex-relay.mjs",
        async login(root: string) {
          await putFixtureFile(
            path.join(root, "providers/codex/login/auth.json"),
            JSON.stringify({
              tokens: {
                id_token: "real-id",
                access_token: "real-codex-access",
                refresh_token: "real-codex-refresh",
                account_id: "real-account",
              },
              last_refresh: new Date().toISOString(),
            })
          );
        },
        create: unownedCodexProvider,
        limits: codexLimits,
      },
      opencode: {
        program: "opencode-simulator.mjs",
        args: ["--relay"],
        async login() {},
        create: unownedOpenCodeProvider,
        limits: openCodeLimits,
      },
      antigravity: {
        program: "antigravity-simulator.mjs",
        async login(root: string) {
          await putFixtureFile(
            path.join(
              root,
              "providers/antigravity/login/antigravity-oauth-token"
            ),
            JSON.stringify({
              token: {
                access_token: "real-agy-access",
                refresh_token: "real-agy-refresh",
                expiry: new Date(Date.now() + 3_600_000).toISOString(),
              },
              auth_method: "consumer",
            })
          );
        },
        create: unownedAntigravityProvider,
        limits: antigravityLimits,
      },
    } as const;
    it.each([
      ["Claude", createClaudeProvider],
      ["Codex", createCodexProvider],
      ["OpenCode", createOpenCodeProvider],
      ["Antigravity", createAntigravityProvider],
    ] as const)(
      "%s opens isolated runs by default: its relay was checked with a real subscription (2026-11-12)",
      async (_name, create) => {
        const env = await setup({});
        const provider = create({
          dataDir: env.root,
          container: env.container,
        });
        expect(provider.credentialRelay?.verified).toBe(true);
      }
    );

    const containerProgram = {
      claude: "claude",
      codex: "codex",
      opencode: "opencode",
      antigravity: "agy",
    } as const;

    it.each(Object.keys(connections) as (keyof typeof connections)[])(
      "%s: a cancel refuses the run's grant at once, cuts the model request, and returns only after the container is removed",
      async (id) => {
        const connection = connections[id];
        const env = await setup({
          [containerProgram[id]]: [
            process.execPath,
            fixture(connection.program),
            ...("args" in connection ? connection.args : []),
          ],
        });
        await connection.login(env.root);
        let provider!: ReturnType<typeof createClaudeProvider>;
        /** 발급을 바꾸지 않고 기록만 하는 spy다. */
        let granted!: MockInstance<CredentialRelay["grant"]>;
        const grants = () =>
          granted.mock.results.map(({ value }) => value.token);
        const network = await relayed(
          id,
          (upstream) => {
            provider = providerOwnership(folders).owning(
              connection.create,
              connection.limits
            )({
              dataDir: env.root,
              container: env.container,
              relay: { upstream, verified: true },
              command: [process.execPath, fixture(connection.program)],
            });
            const relay = provider.credentialRelay as CredentialRelay;
            // 엿볼 중계는 제품 factory가 만든 뒤에만 있어 만든 자리에서 엿보기를 맡긴다.
            granted = ownedSpy(folders, () => vi.spyOn(relay, "grant"));
            return relay;
          },
          { hold: true }
        );

        const input = env.isolated();
        input.access = { ...input.access, toolsBaseUrl: network.tools };
        const cancel = new AbortController();
        const running = provider.adapter.execute(input, control(cancel.signal));
        await folders.wait(network.requested, "CONTAINER_UPSTREAM");
        expect(network.urls).toHaveLength(1);
        cancel.abort();
        // 중단이 효력을 갖는 순간부터 그 권한의 새 요청은 상류에 닿지 않는다.
        expect(
          await relayAnswer(`${network.tools}/api/relay/${id}/any`, {
            method: "POST",
            headers: { authorization: `Bearer ${grants()[0]}` },
          })
        ).toBe(401);
        await folders.wait(network.abandoned, "CONTAINER_UPSTREAM");
        expect(network.closed).toHaveLength(1);
        const result = await folders.within(running, "PROVIDER_EXECUTE");
        expect(result.stopReason).toBe("cancelled");
        expect(network.urls).toHaveLength(1);
        // 실행 시도는 컨테이너를 지운 뒤에야 끝난다(그 전에 같은 자리를 다시 쓰지 않는다).
        const calls = await env.calls();
        expect(removed(calls, nameOf(runCall(calls)))).toBe(true);
        expect(grants()).toHaveLength(1);
      }
    );

    function modelCatalogHosts(
      id: "claude" | "codex" | "opencode" | "agy"
    ): string[] {
      switch (id) {
        case "opencode":
          return ["models.opencode.ai"];
        case "claude":
        case "codex":
        case "agy":
          return [];
      }
    }

    it.each([
      [
        "Claude",
        "claude",
        "claude-relay.mjs",
        createClaudeProvider,
        claudeLimits,
      ],
      ["Codex", "codex", "codex-relay.mjs", createCodexProvider, codexLimits],
      [
        "OpenCode",
        "opencode",
        "opencode-simulator.mjs",
        createOpenCodeProvider,
        openCodeLimits,
      ],
      [
        "Antigravity",
        "agy",
        "antigravity-simulator.mjs",
        createAntigravityProvider,
        antigravityLimits,
      ],
    ] as const)(
      "give an isolated %s run no direct way to the provider's model service: its model traffic leaves only through the credential relay",
      async (_name, id, program, create, _limits) => {
        const env = await setup({
          [id]: [process.execPath, fixture(program)],
        });
        const hub = env.container.relay;
        const opened: string[][] = [];
        const stop = new AbortController();
        // hub의 메서드는 `this`를 쓰지 않아, 만든 hub를 바꾸지 않고 열기만 감싼 새 객체로 넘길 수 있다.
        const watched: typeof hub = {
          ...hub,
          open: (input) => {
            opened.push(input.required.map(({ host }) => host));
            // 열린 목적지만 본다. 프로그램은 닿지 않는 중계를 계속 다시 시도해 스스로 끝나지 않으므로, 중계를 연 뒤 실행을 멈춘다.
            const relay = hub.open(input);
            stop.abort();
            return relay;
          },
        };
        const provider = create({
          dataDir: env.root,
          container: { ...env.container, relay: watched },
          relay: { verified: true },
        });
        await folders.within(
          provider.adapter.execute(env.isolated(), control(stop.signal)),
          "PROVIDER_EXECUTE"
        );
        expect(opened).toHaveLength(1);
        // OpenCode만 공개 모델 목록(로그인 없이 받는 catalog) 주소를 연다. 모델 통신 주소는 열지 않는다.
        expect(opened[0]).toEqual(modelCatalogHosts(id));
      }
    );
  }
);

// 링크를 만들 수 없는 컴퓨터에서는 연결의 로그인이 연결 폴더 자리에 있다. 중계는 이 컴퓨터의 실행이 읽는 그 로그인을 읽는다.
describe(
  "an isolated attempt on a machine that cannot create links",
  needs("docker-isolation"),
  () => {
    const codexLogin = (access: string, refresh = "real-codex-refresh") =>
      JSON.stringify({
        tokens: {
          id_token: "real-id",
          access_token: access,
          refresh_token: refresh,
          account_id: "real-account",
        },
        last_refresh: new Date().toISOString(),
      });
    const agyLogin = (access: string, fields: Record<string, unknown> = {}) =>
      JSON.stringify({
        token: {
          access_token: access,
          token_type: "Bearer",
          refresh_token: "real-agy-refresh",
          expiry: new Date(Date.now() + 3_600_000).toISOString(),
        },
        auth_method: "consumer",
        ...fields,
      });
    const codexRelay = [process.execPath, fixture("codex-relay.mjs")];
    const agy = [process.execPath, fixture("antigravity-simulator.mjs")];
    const connections: {
      name: string;
      id: string;
      programs: Record<string, string[]>;
      place: string[];
      login: (access: string) => string;
      create: (
        options: Parameters<typeof createCodexProvider>[0]
      ) => OwnedProvider<ProviderConnection>;
      limits: CallLimits;
    }[] = [
      {
        name: "Codex (app-server)",
        id: "codex",
        programs: { codex: codexRelay },
        place: ["auth.json"],
        login: (access: string) => codexLogin(access),
        limits: codexLimits,
        create: (options: Parameters<typeof createCodexProvider>[0]) =>
          providerOwnership(folders).owning(
            unownedCodexProvider,
            codexLimits
          )({
            ...options,
            command: [
              process.execPath,
              fixture("replay.mjs"),
              fixture("codex-finish.synthetic.json"),
            ],
          }),
      },
      {
        name: "Codex (exec)",
        id: "codex",
        programs: { codex: codexRelay },
        place: ["auth.json"],
        login: (access: string) => codexLogin(access),
        limits: codexLimits,
        create: (options: Parameters<typeof createCodexProvider>[0]) =>
          providerOwnership(folders).owning(
            unownedCodexProvider,
            codexLimits
          )({
            ...options,
            mode: "exec",
            command: [
              process.execPath,
              fixture("replay.mjs"),
              fixture("codex-exec.synthetic.json"),
            ],
          }),
      },
      {
        name: "Antigravity",
        id: "antigravity",
        programs: { agy },
        place: [".gemini", "antigravity-cli", "antigravity-oauth-token"],
        login: (access: string) => agyLogin(access),
        limits: antigravityLimits,
        create: (options: Parameters<typeof createAntigravityProvider>[0]) =>
          providerOwnership(folders).owning(
            unownedAntigravityProvider,
            antigravityLimits
          )({
            ...options,
            command: agy as [string, ...string[]],
          }),
      },
    ];

    const byName = (name: string) =>
      connections.find((connection) => connection.name === name)!;
    async function noLinkSetup(
      connection: (typeof connections)[number],
      login: string | null,
      options: {
        create?: (
          options: Parameters<typeof createCodexProvider>[0]
        ) => OwnedProvider<ProviderConnection>;
        /** 데이터 폴더를 만들 곳. 기본은 임시 폴더다. */
        base?: string;
      } = {}
    ) {
      const create = options.create ?? connection.create;
      const env = await setup(connection.programs, options.base);
      const folder = path.join(env.root, "providers", connection.id);
      const original = path.join(folder, "login", connection.place.at(-1)!);
      /** 연결 폴더의 로그인 자리. 링크를 만들 수 없으면 이 컴퓨터의 실행·로그인 명령·갱신이 여기의 로그인을 읽고 쓴다. */
      const connectionPlace = path.join(folder, ...connection.place);
      if (login !== null) await putFixtureFile(original, login, 0o600);
      let provider!: OwnedProvider<ProviderConnection>;
      const network = await relayed(connection.id, (upstream) => {
        provider = create({
          dataDir: env.root,
          container: env.container,
          relay: { upstream, verified: true },
        });
        return required(provider, "credentialRelay");
      });
      const isolated = () => {
        const request = env.isolated();
        request.access = { ...request.access, toolsBaseUrl: network.tools };
        return request;
      };
      const onHost = () => {
        const request = isolated();
        delete request.execution;
        return request;
      };
      /** 연결 폴더 자리에 다시 로그인한다(로그인 명령은 연결 폴더에서 돈다: 링크면 따라가 원본에, 아니면 그 자리에 쓴다). */
      const logIn = (contents: string) =>
        putFixtureFile(connectionPlace, contents, 0o600);
      /** 연결 폴더 안에서 그 값을 담은 보통 파일. */
      const holding = async (secret: string) => {
        const found: string[] = [];
        // 연결 폴더가 아직 없으면 담은 파일이 없다.
        const look = async (at: string): Promise<void> => {
          const info = await orIfMissing(
            () => lstat(at),
            hasErrorCode("ENOENT"),
            undefined
          );
          if (info?.isDirectory())
            for (const name of await readdir(at))
              await look(path.join(at, name));
          else if (
            info?.isFile() &&
            (await readFile(at, "utf8")).includes(secret)
          )
            found.push(at);
        };
        await io(() => look(folder));
        return found;
      };
      const runs = async () =>
        (await env.calls()).filter((call) => call.args.includes("run"));
      const authorizations = () =>
        network.seen.map((headers) => headers.authorization);
      const execute = (request: RunRequest) =>
        folders.within(
          provider.adapter.execute(request, control()),
          "PROVIDER_EXECUTE"
        );
      return {
        env,
        network,
        provider: () => provider,
        execute,
        folder,
        original,
        connectionPlace,
        isolated,
        onHost,
        logIn,
        holding,
        runs,
        authorizations,
      };
    }

    describe.each(["EPERM", "ENOTSUP", "EOPNOTSUPP"])(
      "that refuses links with %s",
      (code) => {
        it.each(connections)(
          "completes an isolated $name run with the connection's login, and puts no connection folder, login folder or login in any mount",
          async (connection) => {
            const t = await noLinkSetup(
              connection,
              connection.login("real-access")
            );
            const refuse = refuseLinksIn(t.folder, code);

            const result = await t.execute(t.isolated());
            expect(refusedFolders(refuse)).toEqual([
              path.dirname(t.connectionPlace),
            ]);
            expect(result.stopReason).toBe("completed");
            expect(t.authorizations()).toEqual(["Bearer real-access"]);
            expect(required(t.provider(), "credentialRelay").failed()).toBe(
              false
            );
            const [run] = await t.runs();
            const sources = valuesOf(run!.args, "--mount").map(
              (mount) => /source=([^,]+)/.exec(mount)![1]!
            );
            const organization = path.join(
              t.folder,
              "organizations",
              t.env.org
            );
            expect(
              sources.filter((source) => folderHolds(t.folder, source))
            ).toEqual([organization]);
            expect(JSON.stringify(run)).not.toContain("real-access");
            // 로그인은 연결 폴더 자리 하나에만 있다. 조직 폴더에도 없다.
            expect(await t.holding("real-access")).toEqual([t.connectionPlace]);
          }
        );
      }
    );

    it.each(connections)(
      "sends the next isolated $name run with a login made again at the connection folder's place",
      async (connection) => {
        const t = await noLinkSetup(
          connection,
          connection.login("first-access")
        );
        const refuse = refuseLinksIn(t.folder, "EPERM");

        const first = await t.execute(t.isolated());
        expect(refusedFolders(refuse)).toEqual([
          path.dirname(t.connectionPlace),
        ]);
        expect(first.stopReason).toBe("completed");
        await t.logIn(connection.login("second-access"));
        const second = await t.execute(t.isolated());
        expect(second.stopReason).toBe("completed");
        expect(t.authorizations()).toEqual([
          "Bearer first-access",
          "Bearer second-access",
        ]);
        expect(await t.holding("first-access")).toEqual([]);
        expect(await t.holding("second-access")).toEqual([t.connectionPlace]);
      }
    );

    // 링크를 풀어 복사한 데이터 폴더나 링크 대신 보통 파일을 쓰는 프로그램 판이면 로그인 전용 폴더와 연결 폴더 자리에 로그인이 하나씩 남는다.
    // 링크를 만들 수 없는 컴퓨터의 실행·로그인 명령·갱신은 연결 폴더 자리의 것을 읽고 쓰므로 그것이 연결의 로그인이다.
    it.each(connections)(
      "sends an isolated $name run with the login at the connection folder's place when the login folder also holds one, and sets the login folder's aside",
      async (connection) => {
        const t = await noLinkSetup(
          connection,
          connection.login("copied-access")
        );
        await t.logIn(connection.login("newer-access"));
        const refuse = refuseLinksIn(t.folder, "EPERM");

        const result = await t.execute(t.isolated());
        expect(refusedFolders(refuse)).toEqual([
          path.dirname(t.connectionPlace),
        ]);
        expect(result.stopReason).toBe("completed");
        expect(t.authorizations()).toEqual(["Bearer newer-access"]);
        expect(await t.holding("newer-access")).toEqual([t.connectionPlace]);
        const aside = await t.holding("copied-access");
        expect(aside.map((file) => path.dirname(file))).toEqual([
          path.join(t.folder, "set-aside"),
        ]);
        expect(entryState(t.original)).toBe("absent");
      }
    );

    it.each(connections)(
      "ends an isolated $name run as a relay failure, with nothing reaching the model, when there is no login anywhere",
      async (connection) => {
        const t = await noLinkSetup(connection, null);
        const refuse = refuseLinksIn(t.folder, "EPERM");

        const result = await t.execute(t.isolated());
        expect(refusedFolders(refuse)).toEqual([
          path.dirname(t.connectionPlace),
        ]);
        expect(result.stopReason).toBe("failed");
        expect(result.error).toContain("인증 중계");
        expect(required(t.provider(), "credentialRelay").failed()).toBe(true);
        expect(t.network.urls).toEqual([]);
      }
    );

    it.each(connections)(
      "completes the next isolated $name run after a relay failure once the login is made again at the connection folder's place and the relay is checked again",
      async (connection) => {
        const t = await noLinkSetup(connection, null);
        const refuse = refuseLinksIn(t.folder, "EPERM");

        const first = await t.execute(t.isolated());
        expect(refusedFolders(refuse)).toEqual([
          path.dirname(t.connectionPlace),
        ]);
        expect(first.stopReason).toBe("failed");
        expect(required(t.provider(), "credentialRelay").failed()).toBe(true);
        await t.logIn(connection.login("fixed-access"));
        await required(t.provider(), "credentialRelay").recover();
        expect(required(t.provider(), "credentialRelay").failed()).toBe(false);
        const next = await t.execute(t.isolated());
        expect(next.stopReason).toBe("completed");
        expect(t.authorizations()).toEqual(["Bearer fixed-access"]);
      }
    );

    it("refreshes an expiring Codex login once on this machine at the connection folder's place, and the model gets the refreshed login", async () => {
      const made = await folders.within(
        folders.make("babojubot-refresh-"),
        "CONTAINER_FOLDER"
      );
      const log = path.join(await io(() => realpath(made)), "refreshes.log");
      const expiring = (() => {
        const jwt =
          [{ alg: "none" }, { exp: Math.floor(Date.now() / 1000) + 60 }]
            .map((part) =>
              Buffer.from(JSON.stringify(part)).toString("base64url")
            )
            .join(".") + ".sig";
        return codexLogin(jwt, "first-refresh");
      })();
      const t = await noLinkSetup(byName("Codex (app-server)"), expiring, {
        create: (options) =>
          providerOwnership(folders).owning(
            unownedCodexProvider,
            codexLimits
          )({
            ...options,
            command: [
              process.execPath,
              fixture("codex-refresh.mjs"),
              log,
              "ok",
            ],
          }),
      });
      const refuse = refuseLinksIn(t.folder, "EPERM");

      const result = await t.execute(t.isolated());
      expect(refusedFolders(refuse)).toEqual([path.dirname(t.connectionPlace)]);
      expect(result.stopReason).toBe("completed");
      expect((await readText(log)).split("\n").filter(Boolean)).toHaveLength(1);
      const login = JSON.parse(await readText(t.connectionPlace)) as {
        tokens: Record<string, string>;
      };
      expect(login.tokens.refresh_token).toBe("rotated-refresh-1");
      expect(t.authorizations()).toEqual([
        `Bearer ${login.tokens.access_token}`,
      ]);
      expect(entryState(t.original)).toBe("absent");
    });

    it("refreshes an expiring Antigravity login with agy on this machine at the connection folder's place, and the model gets the refreshed login", async () => {
      const t = await noLinkSetup(
        byName("Antigravity"),
        agyLogin("old-agy-access", {
          expired: true,
          token: {
            access_token: "old-agy-access",
            token_type: "Bearer",
            refresh_token: "real-agy-refresh",
            expiry: new Date(Date.now() - 60_000).toISOString(),
          },
        })
      );
      const refuse = refuseLinksIn(t.folder, "EPERM");

      const result = await t.execute(t.isolated());
      expect(refusedFolders(refuse)).toEqual([path.dirname(t.connectionPlace)]);
      expect(result.stopReason).toBe("completed");
      const login = JSON.parse(await readText(t.connectionPlace)) as {
        token: Record<string, string>;
        refreshed: number;
      };
      expect(login.refreshed).toBe(1);
      expect(t.authorizations()).toEqual([
        `Bearer ${login.token.access_token}`,
      ]);
      expect(entryState(t.original)).toBe("absent");
    });

    it.each(connections)(
      "keeps one $name login while links become impossible and possible again among isolated runs and runs with isolation off, and the model gets the last login",
      async (connection) => {
        const t = await noLinkSetup(connection, connection.login("login-1"));
        const run = async (request: RunRequest) =>
          (await t.execute(request)).stopReason;

        expect(await run(t.isolated())).toBe("completed");
        expect(await run(t.onHost())).toBe("completed");
        // 링크를 모르는 디스크로 데이터 폴더를 옮기면 링크는 따라오지 않는다.
        const refuse = refuseLinksIn(t.folder, "EPERM");
        await io(() => rm(t.connectionPlace, { force: true }));
        expect(await run(t.onHost())).toBe("completed");
        expect(refusedFolders(refuse)).toEqual([
          path.dirname(t.connectionPlace),
          path.dirname(
            path.join(t.folder, "organizations", t.env.org, ...connection.place)
          ),
        ]);
        expect(await run(t.isolated())).toBe("completed");
        await t.logIn(connection.login("login-2"));
        expect(await run(t.isolated())).toBe("completed");
        expect(await run(t.onHost())).toBe("completed");
        refusal = undefined;
        expect(await run(t.onHost())).toBe("completed");
        expect(await run(t.isolated())).toBe("completed");
        await t.logIn(connection.login("login-3"));
        expect(await run(t.isolated())).toBe("completed");
        expect(t.authorizations()).toEqual([
          "Bearer login-1",
          "Bearer login-1",
          "Bearer login-2",
          "Bearer login-2",
          "Bearer login-3",
        ]);
        expect(await t.holding("login-")).toEqual([t.original]);
        expect(
          (await io(() => lstat(t.connectionPlace))).isSymbolicLink()
        ).toBe(true);
        expect(required(t.provider(), "credentialRelay").failed()).toBe(false);
      }
    );

    /**
     * 링크를 모르는 실제 디스크(CI는 vfat 이미지를 loop로 붙인다)에서 링크 거절을 흉내 내지 않고 대표 장면을 돈다.
     * 붙일 수 없는 환경(로컬 기본값, macOS, Windows)에서는 비어 있어 건너뛴다.
     */
    // Linux CI는 BABOJUBOT_REQUIRE_NO_LINK_DIR=1로 이 검사를 필수로 정해, 폴더가 없으면 건너뛰지 않고 실패한다.
    const volume = probeEnvironment({
      need: "linkless-disk",
      probe: () => {
        const folder = process.env.BABOJUBOT_TEST_NO_LINK_DIR ?? "";
        if (folder === "")
          return { missing: "BABOJUBOT_TEST_NO_LINK_DIR가 비어 있다" };
        return statSync(folder, { throwIfNoEntry: false })?.isDirectory()
          ? { value: folder }
          : { missing: `${folder}가 폴더가 아니다` };
      },
    });
    describe("on a real disk that refuses links", needs(volume), () => {
      it("refuses a file link in that folder", async () => {
        const probe = await folders.within(
          folders.make("babojubot-probe-", volume.value!),
          "CONTAINER_FOLDER"
        );
        await io(() => writeFile(path.join(probe, "target"), ""));
        const code = await io(() =>
          symlink(
            path.join(probe, "target"),
            path.join(probe, "link"),
            "file"
          ).then(
            () => "linked",
            (error: NodeJS.ErrnoException) => error.code
          )
        );
        expect(["EPERM", "ENOTSUP", "EOPNOTSUPP"]).toContain(code);
      });

      it.each(connections)(
        "completes isolated $name runs with the connection's login, and the next one with a login made again",
        async (connection) => {
          const t = await noLinkSetup(connection, connection.login("disk-1"), {
            base: volume.value!,
          });

          const run = async () =>
            (
              await folders.within(
                t.provider().adapter.execute(t.isolated(), control()),
                "PROVIDER_EXECUTE"
              )
            ).stopReason;
          expect(await run()).toBe("completed");
          await t.logIn(connection.login("disk-2"));
          expect(await run()).toBe("completed");
          expect(t.authorizations()).toEqual([
            "Bearer disk-1",
            "Bearer disk-2",
          ]);
          expect(await t.holding("disk-2")).toEqual([t.connectionPlace]);
          for (const call of await t.runs())
            expect(JSON.stringify(call)).not.toMatch(/disk-1|disk-2/);
        }
      );
    });
  }
);

describe("docker failures during container cleanup", () => {
  const silentLimitMs = 200;
  const failingSettings = () => ({
    docker: [
      process.execPath,
      "-e",
      `process.stderr.write("Cannot connect to the Docker daemon"); process.exitCode = 1;`,
    ] as const,
    image,
    owner: "owner-test",
    relay: relayHub,
  });

  it("fails leftover cleanup with the cause when the containers cannot be listed", async () => {
    const failing = failingSettings();
    expect(
      await folders.rejection(
        providers.ownCall(
          neverAborted,
          () => createDockerEnvironment(failing).removeOrphans(),
          orphansRemoveMs(0)
        ),
        "CONTAINER_DOCKER"
      )
    ).toEqual(
      failureOf(DockerCommandFailure, {
        code: "LEFTOVER_LIST_FAILED",
        exitCode: 1,
        stderr: "Cannot connect to the Docker daemon",
      })
    );
  });

  it("keeps why a docker command was stopped when it stays silent past its limit", async () => {
    const failing = failingSettings();
    const silent = {
      ...failing,
      docker: [process.execPath, "-e", "setInterval(() => {}, 1000);"] as const,
    };
    const result = await folders.within(
      providers.ownCall(
        neverAborted,
        () => runDocker(silent, ["ps"], silentLimitMs),
        dockerCommandEndMs(silentLimitMs)
      ),
      "CONTAINER_DOCKER"
    );
    expect(result).toMatchObject({
      code: null,
      stopped: "limit",
      stderr: "",
    });
    // 이 프로그램은 SIGTERM을 다루지 않아 끄기 순서(packages/process/supervisor/src/unix.rs `end_tree`)의 첫 SIGTERM으로 끝난다.
    expect(result.signal).toBe(
      process.platform === "win32" ? undefined : "SIGTERM"
    );
  });

  it(
    "keeps the signal that ended a docker command, and fails leftover cleanup with it",
    needs("end-by-signal"),
    async () => {
      const failing = failingSettings();
      const signalled = {
        ...failing,
        docker: [
          process.execPath,
          "-e",
          `process.kill(process.pid, "SIGTERM");`,
        ] as const,
      };
      expect(
        await folders.within(
          providers.ownCall(
            neverAborted,
            () => runDocker(signalled, ["ps"]),
            dockerCommandEndMs()
          ),
          "CONTAINER_DOCKER"
        )
      ).toMatchObject({
        code: null,
        signal: "SIGTERM",
      });
      expect(
        await folders.rejection(
          providers.ownCall(
            neverAborted,
            () => createDockerEnvironment(signalled).removeOrphans(),
            orphansRemoveMs(0)
          ),
          "CONTAINER_DOCKER"
        )
      ).toEqual(
        failureOf(DockerCommandFailure, {
          code: "LEFTOVER_LIST_FAILED",
          exitCode: null,
          signal: "SIGTERM",
          stderr: "",
        })
      );
    }
  );

  it.each<{ what: string; result: TreeStub["result"]; cause: unknown }>([
    {
      what: "was refused",
      result: () => Promise.reject(refusedLaunch),
      cause: sameAs(refusedLaunch),
    },
    {
      what: "could not start",
      result: () => ({
        started: false,
        error: missingDocker,
        reason: "spawn docker ENOENT",
      }),
      cause: sameAs(missingDocker),
    },
  ])(
    "keeps the original failure of a docker command that $what",
    async ({ result, cause }) => {
      const failing = failingSettings();
      await expect(
        treeCalls.run(
          { result, ran: [] },
          () => createDockerEnvironment(failing).removeOrphans(),
          folders
        )
      ).rejects.toEqual(
        failureOf(DockerCommandFailure, {
          code: "LEFTOVER_LIST_FAILED",
          failure: "not-started",
          cause,
        })
      );
    }
  );

  it("keeps both why a docker command was stopped and the signal that ended it", async () => {
    const failing = failingSettings();
    const stub: TreeStub = { result: stoppedBySignal, ran: [] };
    await expect(
      treeCalls.run(stub, () => runDocker(failing, ["ps"]), folders)
    ).resolves.toMatchObject({
      code: null,
      stopped: "limit",
      signal: "SIGKILL",
    });
    await expect(
      treeCalls.run(
        stub,
        () => createDockerEnvironment(failing).removeOrphans(),
        folders
      )
    ).rejects.toEqual(
      failureOf(DockerCommandFailure, {
        code: "LEFTOVER_LIST_FAILED",
        exitCode: null,
        stopped: "limit",
        signal: "SIGKILL",
        stderr: "",
      })
    );
    expect(stub.ran).toEqual([
      [expect.objectContaining({ command: failing.docker, args: ["ps"] })],
      [
        expect.objectContaining({
          command: failing.docker,
          args: [
            "ps",
            "-aq",
            "--filter",
            `label=babojubot.owner=${failing.owner}`,
          ],
        }),
      ],
    ]);
  });

  it("fails leftover cleanup with the output limit as the cause when docker prints too much", async () => {
    const failing = failingSettings();
    const flooding = {
      ...failing,
      docker: [
        process.execPath,
        "-e",
        `process.stdout.write("x".repeat(2 * 1024 * 1024)); setInterval(() => {}, 1000);`,
      ] as const,
    };
    // 이 프로그램은 SIGTERM을 다루지 않아 끄기 순서(packages/process/supervisor/src/unix.rs `end_tree`)의 첫 SIGTERM으로 끝난다.
    expect(
      await folders.rejection(
        providers.ownCall(
          neverAborted,
          () => createDockerEnvironment(flooding).removeOrphans(),
          orphansRemoveMs(0)
        ),
        "CONTAINER_DOCKER"
      )
    ).toEqual(
      failureOf(DockerCommandFailure, {
        code: "LEFTOVER_LIST_FAILED",
        exitCode: null,
        stopped: "output",
        stderr: "",
      })
    );
  });

  it("leaves why a container could not be removed", async () => {
    const failing = failingSettings();
    const warned = ownedSpy(folders, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    expect(
      await folders.within(
        providers.ownCall(
          neverAborted,
          () => removeContainer(failing, "babojubot-test"),
          reportAfter(containerRemoveMs)
        ),
        "CONTAINER_DOCKER"
      )
    ).toBe("unknown");
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      {
        event: "provider.container-kept",
        fields: { container: "babojubot-test", exitCode: 1 },
      },
    ]);
    expect(JSON.stringify(warned.mock.calls)).not.toContain(
      "Cannot connect to the Docker daemon"
    );
  });

  it("leaves the cause when docker could not start to remove a container", async () => {
    const warned = ownedSpy(folders, () =>
      vi.spyOn(console, "warn")
    ).mockImplementation(() => {});
    const missing = {
      ...failingSettings(),
      docker: ["no-such-docker"] as const,
    };
    expect(
      await folders.within(
        providers.ownCall(
          neverAborted,
          () => removeContainer(missing, "babojubot-test"),
          reportAfter(containerRemoveMs)
        ),
        "CONTAINER_DOCKER"
      )
    ).toBe("unknown");
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      {
        event: "provider.container-kept",
        fields: {
          container: "babojubot-test",
          exitCode: null,
          failure: "not-started",
        },
        cause: "ENOENT",
      },
    ]);
  });
});

describe("a leftover container that cannot be removed", () => {
  it("stays listed until docker confirms that it is gone, and only it is asked about", async () => {
    ownedSpy(folders, () => vi.spyOn(console, "warn")).mockImplementation(
      () => {}
    );
    const kept = crypto.randomUUID().replaceAll("-", "").slice(0, 12);
    const answer = (code: number, stdout: string, stderr = "") => ({
      started: true,
      code,
      signal: null,
      stdout: Buffer.from(stdout),
      stderr: Buffer.from(stderr),
      excess: { stdout: false, stderr: false },
    });
    let daemon: "refuses" | "unreachable" | "removed" = "refuses";
    const stub: TreeStub = {
      ran: [],
      result: () => {
        const [{ args }] = stub.ran.at(-1) as [{ args: string[] }];
        if (args[0] === "ps") return answer(0, `${kept}\n`);
        switch (daemon) {
          case "refuses":
            return args[0] === "rm"
              ? answer(1, "", "removal is already in progress")
              : answer(0, "[]");
          case "unreachable":
            return answer(1, "", "Cannot connect to the Docker daemon");
          case "removed":
            return answer(1, "", `Error: No such container: ${kept}`);
        }
      },
    };
    const environment = createDockerEnvironment({
      docker: ["docker"],
      image,
      owner: "owner-test",
      relay: relayHub,
    });
    const own = <T>(call: () => Promise<T>) =>
      providers.ownCall(
        neverAborted,
        () => treeCalls.run(stub, call, folders),
        orphansRemoveMs(1)
      );
    const notice = () =>
      cleanupList
        .notices()
        .find((each) => each.kind === "container" && each.container === kept);
    const recheck = () =>
      folders.within(
        own(() => cleanupList.recheck()),
        "CONTAINER_DOCKER"
      );

    expect(
      await folders.rejection(
        own(() => environment.removeOrphans()),
        "CONTAINER_DOCKER"
      )
    ).toMatchObject({ code: "LEFTOVER_CONTAINERS_NOT_REMOVED" });
    const listed = notice();
    expect(listed).toMatchObject({ kind: "container", container: kept });
    stub.ran = [];

    expect((await recheck()).unconfirmed).not.toContain(listed!.id);
    expect(notice()).toEqual(listed);

    daemon = "unreachable";
    expect((await recheck()).unconfirmed).toContain(listed!.id);
    expect(notice()).toEqual(listed);

    daemon = "removed";
    await recheck();
    expect(notice()).toBeUndefined();
    const asked = stub.ran.map(
      ([options]) => (options as { args: string[] }).args
    );
    expect(asked.every((args) => args.at(-1) === kept)).toBe(true);
  });
});

describe("the isolation probe", needs("docker-isolation"), () => {
  type ProbeRun = ReturnType<
    ReturnType<typeof createDockerEnvironment>["probe"]
  >;
  const probe = (
    environment: ReturnType<typeof createDockerEnvironment>,
    input: Parameters<ReturnType<typeof createDockerEnvironment>["probe"]>[0]
  ) =>
    providers.ownCall(
      neverAborted,
      (signal) => environment.probe(input, signal),
      isolationProbeMs
    );
  /** 중계의 도구 경로에 한 번 묻고 나서 모두 막힌 결과를 내는 검사 프로그램. 지우기는 시험이 놓아 줄 때까지 붙잡힌다. */
  async function probeScene(
    hub: RelayHub,
    call?: (start: () => ProbeRun) => Acquiring<Awaited<ProbeRun>>
  ) {
    const root = await folders.within(
      folders.make("babojubot-probe-users-"),
      "CONTAINER_FOLDER"
    );
    const answer = path.join(root, "answer.cjs");
    const p = fixturePoints.scene();
    await folders.step("CONTAINER_IO", async () => {
      await writeFile(
        answer,
        [
          'const http = require("node:http"), path = require("node:path");',
          'const mount = JSON.parse(process.env.FAKE_DOCKER_MOUNTS).find((m) => m.target === "/run/babojubot");',
          'http.get({ socketPath: path.join(mount.source, "tools.sock"), path: "/api/tools/mcp" }, (answer) => {',
          "  answer.resume();",
          `  answer.on("end", () => console.log(${JSON.stringify(JSON.stringify({ interfaces: [], reached: [], proxied: [], toolsReached: true, failures: [], proxyEnv: true }))}));`,
          "});",
        ].join("\n")
      );
      await writeFile(
        path.join(root, "fixture-points.json"),
        JSON.stringify(p.address)
      );
    });
    const environment = createDockerEnvironment({
      docker: [
        process.execPath,
        fixture("fake-docker.mjs"),
        root,
        JSON.stringify({ node: [process.execPath, answer] }),
      ],
      image,
      owner: "owner-test",
      relay: hub,
    });
    const seen = { done: false };
    let running!: ProbeRun;
    let finished!: Acquiring<Awaited<ProbeRun>>;
    if (call) {
      const stop = new AbortController();
      folders.atClose(() => stop.abort());
      finished = call(() => {
        running = environment.probe(
          { blocked: [], forbidden: [] },
          stop.signal
        );
        return running;
      });
    } else {
      finished = folders.acquire(
        (stop): ProbeRun => {
          running = environment.probe({ blocked: [], forbidden: [] }, stop);
          return running.then((result) => {
            seen.done = true;
            return result;
          });
        },
        "ends by itself",
        "an isolation probe",
        { cancel: { endMs: isolationProbeMs } }
      );
    }
    const users = usersEndedOf(running)!;
    const seenUsers = { ended: false };
    const usersEnd = folders.observe(
      users.then(() => {
        seenUsers.ended = true;
      }),
      "the probe's users ended"
    );
    return {
      seen,
      seenUsers,
      finished,
      runStarted: () =>
        p.reached("docker:run", "CONTAINER_USERS_START", {
          endsWith: finished,
        }),
      removalAsked: () =>
        p.reached("docker:rm", "CONTAINER_USERS_REMOVAL", {
          endsWith: finished,
        }),
      users: () => users,
      usersEnd,
      releaseRemoval: () => p.release("rm"),
    };
  }

  it("tells that the isolation probe stopped using its fixtures while its container's removal is still held", async () => {
    const scene = await probeScene(relayHub);
    await Promise.all([
      folders.within(scene.finished, "CONTAINER_PROBE"),
      (async () => {
        await scene.runStarted();
        expect(scene.seenUsers.ended).toBe(false);
        await scene.removalAsked();
        expect(scene.users()).toBeDefined();
        await folders.wait(scene.usersEnd, "CONTAINER_USERS_ENDED");
        expect(scene.seen.done).toBe(false);
        scene.releaseRemoval();
      })(),
    ]);
  });

  it("tells that the isolation probe stopped using its fixtures only with its end when its relay's tools hook returns no promise", async () => {
    const scene = await probeScene(relayHubWithoutToolsEnd);
    const observed = { endedAfterDone: false };
    await Promise.all([
      folders.within(scene.finished, "CONTAINER_PROBE"),
      (async () => {
        await scene.removalAsked();
        expect(scene.users()).toBeDefined();
        const users = folders.observe(
          scene.users()!.then(() => {
            observed.endedAfterDone = scene.seen.done;
          }),
          "the probe's users ended"
        );
        // users 끝을 본 쪽이 그 순간 실행이 끝났는지 함께 기록한다. 그 기록이 실행 종료와 설비 사용 종료의 순서를 보인다.
        scene.releaseRemoval();
        await folders.wait(users, "CONTAINER_USERS_ENDED");
      })(),
    ]);
    expect(observed.endedAfterDone).toBe(true);
  });

  // 끄기를 확인하지 못한 docker 클라이언트는 아직 시험 설비를 쓸 수 있어, 중계가 다 비어도 신호를 앞당기지 않는다.
  it("tells that the isolation probe stopped using its fixtures only with its end when its docker client was not confirmed stopped", async () => {
    const stub: TreeStub = {
      result: () => Promise.reject(new Error("the docker client was left")),
      ran: [],
    };
    const environment = createDockerEnvironment({
      docker: ["docker"],
      image,
      owner: "owner-test",
      relay: relayHub,
    });
    const seen = { settled: false, endedAfterSettled: false };
    let running!: ReturnType<typeof environment.probe>;
    const probed = providers.ownCall(
      neverAborted,
      (signal) =>
        treeCalls.run(
          stub,
          () => {
            running = environment.probe({ blocked: [], forbidden: [] }, signal);
            return running.finally(() => {
              seen.settled = true;
            });
          },
          folders
        ),
      isolationProbeMs
    );
    expect(usersEndedOf(running)).toBeDefined();
    const users = folders.observe(
      usersEndedOf(running)!.then(() => {
        seen.endedAfterSettled = seen.settled;
      }),
      "the probe's users ended"
    );
    expect(await folders.rejection(probed, "CONTAINER_PROBE")).toEqual(
      failureOf(AggregateError, {})
    );
    await folders.wait(users, "CONTAINER_USERS_ENDED");
    expect(seen.endedAfterSettled).toBe(true);
  });

  // 트리가 끝난 것은 확인했고 출력만 열려 있다. 컨테이너를 더 만들 수 없으므로 다음 서버 시작까지 남기지 않고 바로 지운다.
  it("removes the probe's container and still fails when its docker client ended with its output held open", async () => {
    // docker처럼 `run`이 만든 이름만 알고, 그 이름을 지운 뒤에만 없다고 답한다.
    const container = { name: "", removed: false };
    const stub: TreeStub = {
      result: () => {
        const [{ args }] = stub.ran.at(-1) as [{ args: string[] }];
        const known = args.at(-1) === container.name && !container.removed;
        const answered = (code: number, stderr = "") => ({
          started: true as const,
          code,
          signal: null,
          stdout: Buffer.alloc(0),
          stderr: Buffer.from(stderr),
        });
        switch (args[0]) {
          case "run":
            container.name = args[args.indexOf("--name") + 1]!;
            return Promise.reject(new OutputOpenAfterEnd(endLimitMs));
          case "rm":
            if (known) container.removed = true;
            return known ? answered(0) : answered(1, "No such container");
          default:
            return known ? answered(0) : answered(1, "No such container");
        }
      },
      ran: [],
    };
    const environment = createDockerEnvironment({
      docker: ["docker"],
      image,
      owner: "owner-test",
      relay: relayHub,
    });
    const probed = providers.ownCall(
      neverAborted,
      (signal) =>
        treeCalls.run(
          stub,
          () => environment.probe({ blocked: [], forbidden: [] }, signal),
          folders
        ),
      isolationProbeMs
    );
    expect(await folders.rejection(probed, "CONTAINER_PROBE")).toEqual(
      failureOf(DockerCommandFailure, {
        code: "PROBE_CONTAINER_FAILED",
        failure: "output-open",
        cause: failureOf(OutputOpenAfterEnd, { ms: endLimitMs }),
      })
    );
    const [ran, ...after] = (stub.ran as [{ args: string[] }][]).map(
      ([{ args }]) => args
    );
    expect(ran?.[0]).toBe("run");
    expect(container).toEqual({
      name: expect.stringMatching(/^babojubot-probe-/),
      removed: true,
    });
    expect(after).toEqual([
      ["rm", "-f", container.name],
      ["container", "inspect", container.name],
    ]);
  });

  it("waits for the relay's held tools work before telling the isolation probe's users ended, when the relay closed", async () => {
    const tools = folders.gate();
    const hub = attachedRelayHub(folders, { held: tools.wait(neverAborted) });
    const scene = await probeScene(hub);
    const seen = { toolsOpened: false, usersAfterTools: false };
    const users = folders.observe(
      scene.users()!.then(() => {
        seen.usersAfterTools = seen.toolsOpened;
      }),
      "the probe's users ended"
    );
    await scene.runStarted();
    expect(scene.seenUsers.ended).toBe(false);
    await scene.removalAsked();
    expect(scene.users()).toBeDefined();
    scene.releaseRemoval();
    await folders.within(scene.finished, "CONTAINER_PROBE");
    seen.toolsOpened = true;
    tools.open();
    await folders.wait(users, "CONTAINER_USERS_ENDED");
    expect(seen.usersAfterTools).toBe(true);
  });

  it("waits for the relay's held tools work before telling the isolation probe's users ended, when the relay did not close", async () => {
    const tools = folders.gate();
    const hub = attachedRelayHub(folders, { held: tools.wait(neverAborted) });
    const scene = await probeScene(
      hub,
      (start) =>
        failingRelayClosesDuring(
          folders,
          (address) => path.basename(address) === relaySockets.egress,
          start
        ).result
    );
    const seen = { toolsOpened: false, usersAfterTools: false };
    const users = folders.observe(
      scene.users()!.then(() => {
        seen.usersAfterTools = seen.toolsOpened;
      }),
      "the probe's users ended"
    );
    await scene.runStarted();
    expect(scene.seenUsers.ended).toBe(false);
    await scene.removalAsked();
    expect(scene.users()).toBeDefined();
    scene.releaseRemoval();
    expect(
      await folders.rejection(scene.finished, "CONTAINER_PROBE")
    ).toMatchObject({ code: "relay_folder_kept" });
    seen.toolsOpened = true;
    tools.open();
    await folders.wait(users, "CONTAINER_USERS_ENDED");
    expect(seen.usersAfterTools).toBe(true);
  });

  it("waits for the relay's held tools work before telling the isolation probe's users ended, when its docker client was not confirmed stopped", async () => {
    const tools = folders.gate();
    const hub = attachedRelayHub(folders, { held: tools.wait(neverAborted) });
    const seen = {
      toolsAnswered: false,
      toolsOpened: false,
      usersAfterTools: false,
    };
    const left = new Error("the docker client was left");
    const stub: TreeStub = {
      ran: [],
      result: async () => {
        const recorded = stub.ran.at(-1)?.[0];
        if (
          typeof recorded !== "object" ||
          recorded === null ||
          !("args" in recorded) ||
          !Array.isArray(recorded.args)
        )
          throw new Error("the probe command was not recorded");
        const args = recorded.args.filter(
          (arg): arg is string => typeof arg === "string"
        );
        const mount = valuesOf(args, "--mount").find((value) =>
          value.includes(",target=/run/babojubot")
        );
        const source = mount && /source=([^,]+)/.exec(mount)?.[1];
        if (!source)
          throw new Error("the probe command did not mount its relay");
        await folders.step(
          "CONTAINER_IO",
          (signal) =>
            new Promise<void>((resolve, reject) => {
              const request = http.get(
                {
                  socketPath: path.join(source, "tools.sock"),
                  path: "/api/tools/mcp",
                  signal,
                },
                (answer) => {
                  answer.once("error", reject);
                  answer.once("end", () => {
                    seen.toolsAnswered = true;
                    resolve();
                  });
                  answer.resume();
                }
              );
              request.once("error", reject);
            }),
          { cancel: { endMs: stageTierMs.step } }
        );
        throw left;
      },
    };
    const environment = createDockerEnvironment({
      docker: ["docker"],
      image,
      owner: "owner-test",
      relay: hub,
    });
    let running!: ProbeRun;
    const probed = providers.ownCall(
      neverAborted,
      (signal) =>
        treeCalls.run(
          stub,
          () => {
            running = environment.probe({ blocked: [], forbidden: [] }, signal);
            return running;
          },
          folders
        ),
      isolationProbeMs
    );
    const users = folders.observe(
      usersEndedOf(running)!.then(() => {
        seen.usersAfterTools = seen.toolsOpened;
      }),
      "the probe's users ended"
    );
    expect(usersEndedOf(running)).toBeDefined();
    // 실행기는 대역이 던진 오류를 끝남 정보로만 남기므로, 끄기를 확인하지 못한 두 실패의 모양과 도구 요청이 답을 받은 기록으로 본다.
    expect(await folders.rejection(probed, "CONTAINER_PROBE")).toEqual(
      failureOf(AggregateError, {
        errors: [
          failureOf(DockerCommandFailure, {
            code: "PROBE_CONTAINER_FAILED",
            failure: "not-confirmed-stopped",
            cause: sameAs(left),
          }),
          failureOf(ContainerLeaseFailure, {
            code: "CREATION_UNCONFIRMED",
            cause: failureOf(DockerCommandFailure, {
              code: "CLIENT_NOT_CONFIRMED_STOPPED",
              failure: "not-confirmed-stopped",
              cause: sameAs(left),
            }),
          }),
        ],
      })
    );
    expect(seen.toolsAnswered).toBe(true);
    seen.toolsOpened = true;
    tools.open();
    await folders.wait(users, "CONTAINER_USERS_ENDED");
    expect(seen.usersAfterTools).toBe(true);
  });

  // 확인하지 못한 검사는 "막혔다"가 아니다. 결과를 모를 때 안전한 쪽은 확인 불가다.
  it("reports the checks it could not complete as unverified and names each failure from the original error's code and name", async () => {
    const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    const root = await folders.within(
      folders.make("babojubot-probe-"),
      "CONTAINER_FOLDER"
    );
    // 컨테이너 안 확인 스크립트 대신 정해진 결과를 내는 프로그램. 확인 스크립트는 원래 오류의 code·name(답이 없으면 기다린 시간)만 보낸다.
    const answer = path.join(root, "answer.mjs");
    await folders.step("CONTAINER_IO", () =>
      writeFile(
        answer,
        `console.log(${JSON.stringify(
          JSON.stringify({
            interfaces: [],
            reached: [],
            proxied: [],
            toolsReached: false,
            failures: [
              { probe: "tools", code: "ECONNREFUSED", name: "Error" },
              { probe: "proxied", name: "TypeError" },
              { probe: "proxied", timeoutMs: 5000 },
              { probe: "direct", code: 7, name: "RangeError" },
            ],
            proxyEnv: true,
          })
        )});\n`
      )
    );
    warned.mockClear().mockImplementation(() => {});
    const environment = createDockerEnvironment({
      docker: [
        process.execPath,
        fixture("fake-docker.mjs"),
        root,
        JSON.stringify({ node: [process.execPath, answer] }),
      ],
      image,
      owner: "owner-test",
      relay: relayHub,
    });
    expect(
      await folders.within(
        probe(environment, { blocked: [], forbidden: [] }),
        "CONTAINER_PROBE"
      )
    ).toEqual({
      interfaces: [],
      reached: [],
      proxied: [],
      toolsReached: false,
      unverified: ["tools", "proxied", "direct"],
    });
    expect(loggedDiagnostics(warned.mock.calls)).toEqual([
      {
        event: "isolation.probe-check-failed",
        fields: { probe: "tools", failure: "ECONNREFUSED" },
      },
      {
        event: "isolation.probe-check-failed",
        fields: { probe: "proxied", failure: "TypeError" },
      },
      {
        event: "isolation.probe-check-failed",
        fields: { probe: "proxied", timeoutMs: 5000 },
      },
      {
        event: "isolation.probe-check-failed",
        fields: { probe: "direct", failure: "RangeError" },
      },
    ]);
  });

  /** 모든 검사를 끝까지 한 확인 결과를 내는 가짜 docker와 그 기록 폴더. `files`는 가짜 docker의 상태 파일이다(`rm-fails` 등). */
  async function cleanProbe(files: Record<string, string> = {}) {
    const root = await folders.within(
      folders.make("babojubot-probe-"),
      "CONTAINER_FOLDER"
    );
    const answer = path.join(root, "answer.mjs");
    await folders.step("CONTAINER_IO", async () => {
      for (const [name, value] of Object.entries(files))
        await writeFile(path.join(root, name), value);
      await writeFile(
        answer,
        `console.log(${JSON.stringify(
          JSON.stringify({
            interfaces: [],
            reached: [],
            proxied: [],
            toolsReached: true,
            failures: [],
            proxyEnv: true,
          })
        )});\n`
      );
    });
    const environment = createDockerEnvironment({
      docker: [
        process.execPath,
        fixture("fake-docker.mjs"),
        root,
        JSON.stringify({ node: [process.execPath, answer] }),
      ],
      image,
      owner: "owner-test",
      relay: attachedRelayHub(folders),
    });
    const removals = async () =>
      (await dockerCalls(root)).filter((call) => call.args[0] === "rm");
    return { environment, removals };
  }

  // 중계 닫기와 확인 컨테이너 지우기는 서로 독립인 정리라 한쪽이 실패해도 다른 쪽을 하고, 실패는 확인의 실패로 드러난다.
  // 확인이 실패하면 관문은 격리 환경 없음으로 본다.
  it("still removes its container when the relay does not close, and fails the check", async () => {
    const { environment, removals } = await cleanProbe();
    // 중계 폴더는 공유 임시 폴더에 무작위 이름으로 생겨 이 시험만의 경로로 고를 수 없어, 결함을 이 시험이 부른 확인 호출에 묶는다.
    // 닫기 실패를 알려도 서버는 실제로 닫힌다. 닫힘을 확인하지 못한 중계가 남긴 폴더는 확인이 끝난 뒤 정리가 지운다.
    const { failedAt, result: probing } = failingRelayClosesDuring(
      folders,
      (address) => path.basename(address) === relaySockets.egress,
      () => environment.probe({ blocked: [], forbidden: [] }, neverAborted)
    );
    // 남긴 폴더의 위치는 대역이 실패시킨 닫기 뒤에야 알므로 거절을 먼저 받는다.
    const failure = await folders.rejection(probing, "CONTAINER_PROBE");
    expect(failedAt.map((address) => path.basename(address))).toEqual([
      relaySockets.egress,
    ]);
    expect(failure).toMatchObject({
      message: `the relay could not be closed; its folder ${path.dirname(failedAt[0]!)} is kept`,
      code: "relay_folder_kept",
      cause: {
        code: "EBUSY",
      },
    });
    expect(await removals()).toEqual([
      {
        args: ["rm", "-f", expect.stringMatching(/^babojubot-probe-/)],
        relayOpen: false,
      },
    ]);
  });

  it("fails the check when its container cannot be removed, after closing the relay", async () => {
    const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    const { environment, removals } = await cleanProbe({ "rm-fails": "" });
    warned.mockClear().mockImplementation(() => {});
    const failure = await folders.rejection(
      probe(environment, { blocked: [], forbidden: [] }),
      "CONTAINER_PROBE"
    );
    // 가짜 docker가 rm 때 중계 소켓이 남았는지(`relayOpen`) 기록한다.
    const removed = await removals();
    const container = String(removed[0]?.args[2]);
    expect(container).toMatch(/^babojubot-probe-/);
    expect(removed).toEqual(
      Array.from({ length: 3 }, () => ({
        args: ["rm", "-f", container],
        relayOpen: false,
      }))
    );
    expect(failure).toEqual(
      failureOf(ContainerLeaseFailure, {
        detail: { code: "REMOVE_UNCONFIRMED", container },
      })
    );
  });

  // 정리 실패만 남기면 확인 컨테이너의 끝남 코드와 오류 출력이 사라진다.
  it("keeps the probe container's own failure when removing the container fails too", async () => {
    const warned = ownedSpy(folders, () => vi.spyOn(console, "warn"));
    const root = await folders.within(
      folders.make("babojubot-probe-"),
      "CONTAINER_FOLDER"
    );
    const broken = path.join(root, "broken.mjs");
    await folders.step("CONTAINER_IO", async () => {
      await writeFile(path.join(root, "rm-fails"), "");
      await writeFile(
        broken,
        `process.stderr.write("probe broke"); process.exitCode = 3;\n`
      );
    });
    warned.mockClear().mockImplementation(() => {});
    const environment = createDockerEnvironment({
      docker: [
        process.execPath,
        fixture("fake-docker.mjs"),
        root,
        JSON.stringify({ node: [process.execPath, broken] }),
      ],
      image,
      owner: "owner-test",
      relay: relayHub,
    });
    const failure = await folders.rejection(
      probe(environment, { blocked: [], forbidden: [] }),
      "CONTAINER_PROBE"
    );
    if (!(failure instanceof AggregateError))
      throw new Error(`expected both failures, got ${String(failure)}`, {
        cause: failure,
      });
    const [ran, removed, ...rest] = failure.errors as Error[];
    expect(rest).toEqual([]);
    expect(ran).toEqual(
      failureOf(DockerCommandFailure, {
        code: "PROBE_CONTAINER_FAILED",
        exitCode: 3,
        stderr: "probe broke",
      })
    );
    expect(removed).toEqual(
      failureOf(ContainerLeaseFailure, {
        detail: {
          code: "REMOVE_UNCONFIRMED",
          container: expect.stringMatching(/^babojubot-probe-/),
        },
      })
    );
  });
});

/**
 * 실제 확인 스크립트를 이 컴퓨터에서 돌린다: 가짜 docker가 `node`를 이 프로그램으로 바꾸고, 먼저 읽히는 모듈이 컨테이너 네트워크를 대신한다.
 * 장치는 loopback뿐이고, 중계 포트(127.0.0.1:39280·39281)는 이 확인이 연 실제 중계의 파일 소켓으로 잇는다.
 * 직접 연결은 `direct.json`에 적은 주소만 정한 결과를 내어 `direct-answered.log`에 남기고, 그 밖은 실제로 연결한다.
 */
const containerNetwork = `
import { appendFileSync, readFileSync } from "node:fs";
import net from "node:net";
import os from "node:os";
import path from "node:path";
// --network none의 컨테이너에는 loopback만 있다.
os.networkInterfaces = () => ({
  lo: [{ address: "127.0.0.1", netmask: "255.0.0.0", family: "IPv4", mac: "00:00:00:00:00:00", internal: true, cidr: "127.0.0.1/8" }],
});
const mounts = JSON.parse(process.env.FAKE_DOCKER_MOUNTS);
const relay = mounts.find((mount) => mount.target === "/run/babojubot").source;
const outcomes = JSON.parse(readFileSync(new URL("./direct.json", import.meta.url), "utf8"));
const answers = JSON.parse(readFileSync(new URL("./answers.json", import.meta.url), "utf8"));
const relayed = { 39280: "egress.sock", 39281: "tools.sock" };
process.env.HTTPS_PROXY = "http://127.0.0.1:39280";
const real = net.connect;
/** 연결되자마자 정한 글자를 답하고, 닫지 않는 상대. 열린 연결처럼 프로세스를 붙들고, 시한은 실제 타이머로 지난다. */
const answering = (text) => {
  const socket = new net.Socket();
  let timer;
  socket.write = () => true;
  socket.setTimeout = (ms, callback) => {
    if (callback) socket.once("timeout", callback);
    timer = setTimeout(() => socket.emit("timeout"), ms);
    return socket;
  };
  socket.destroy = () => {
    clearTimeout(timer);
    return socket;
  };
  setImmediate(() => {
    socket.emit("connect");
    socket.emit("data", Buffer.from(text));
  });
  return socket;
};
const connect = (options, ...rest) => {
  if (typeof options === "object" && options.host === "127.0.0.1" && answers[options.port] !== undefined)
    return answering(answers[options.port]);
  if (typeof options === "object" && options.host === "127.0.0.1" && relayed[options.port])
    return real({ path: path.join(relay, relayed[options.port]) }, ...rest);
  const outcome = typeof options === "object" ? outcomes[options.host + ":" + options.port] : undefined;
  if (outcome === undefined) return real(options, ...rest);
  appendFileSync(new URL("./direct-answered.log", import.meta.url), options.host + ":" + options.port + " " + outcome + "\\n");
  const socket = new net.Socket();
  setImmediate(() => {
    if (outcome === "connected") socket.emit("connect");
    else if (outcome === "silent") socket.emit("timeout");
    else socket.emit("error", Object.assign(new Error(outcome), { code: outcome }));
  });
  return socket;
};
net.connect = connect;
net.createConnection = connect;
`;

describe(
  "the isolation probe script against its relay",
  needs("docker-isolation"),
  () => {
    /** `direct`는 직접 연결의 정한 결과(`host:port` → 결과), `answers`는 중계 포트 대신 답할 글자(포트 → 글자)다. */
    async function probeEnvironmentWith(
      direct: Record<string, string> = {},
      answers: Record<string, string> = {}
    ) {
      return (await probeSetup(direct, answers)).environment;
    }

    /** `answered`는 가짜 네트워크가 실제로 낸 직접 연결 결과(`<주소>:<포트> <결과>`)를 겹치지 않게 돌려준다. */
    async function directProbeEnvironment(direct: Record<string, string>) {
      const { root, environment } = await probeSetup(direct, {});
      const answered = async () =>
        folders.step("CONTAINER_IO", async () => [
          ...new Set(
            (await readFile(path.join(root, "direct-answered.log"), "utf8"))
              .trim()
              .split("\n")
          ),
        ]);
      return { environment, answered };
    }
    const probe = (
      environment: ReturnType<typeof createDockerEnvironment>,
      input: Parameters<ReturnType<typeof createDockerEnvironment>["probe"]>[0]
    ) =>
      providers.ownCall(
        neverAborted,
        (signal) => environment.probe(input, signal),
        isolationProbeMs
      );

    async function probeSetup(
      direct: Record<string, string>,
      answers: Record<string, string>
    ) {
      const root = await folders.within(
        folders.make("babojubot-probe-"),
        "CONTAINER_FOLDER"
      );
      const network = path.join(root, "container-network.mjs");
      await folders.step("CONTAINER_IO", async () => {
        await writeFile(network, containerNetwork);
        await writeFile(path.join(root, "direct.json"), JSON.stringify(direct));
        await writeFile(
          path.join(root, "answers.json"),
          JSON.stringify(answers)
        );
      });
      const environment = createDockerEnvironment({
        docker: [
          process.execPath,
          fixture("fake-docker.mjs"),
          root,
          JSON.stringify({ node: [process.execPath, "--import", network] }),
        ],
        image,
        owner: "owner-test",
        relay: relayHub,
      });
      return { root, environment };
    }

    // 결과 줄을 읽지 못한 검사는 그 이유(구문 오류, 모양)를 구조로 남긴 실패다.
    it.each([
      [
        "a line that is not JSON",
        "not a result",
        { part: "json", cause: failureOf(SyntaxError, {}) },
      ],
      [
        "JSON that is not a result",
        JSON.stringify({ interfaces: 1 }),
        { part: "shape" },
      ],
    ] as const)(
      "refuses an isolation probe that printed %s",
      async (_case, line, fields) => {
        const root = await folders.within(
          folders.make("babojubot-probe-"),
          "CONTAINER_FOLDER"
        );
        const printer = path.join(root, "printer.mjs");
        await folders.step("CONTAINER_IO", () =>
          writeFile(
            printer,
            `await new Promise((resolve) => process.stdout.write(${JSON.stringify(line + "\n")}, resolve)); process.exit(0);\n`
          )
        );
        const environment = createDockerEnvironment({
          docker: [
            process.execPath,
            fixture("fake-docker.mjs"),
            root,
            JSON.stringify({ node: [process.execPath, "--import", printer] }),
          ],
          image,
          owner: "owner-test",
          relay: relayHub,
        });
        expect(
          await folders.rejection(
            probe(environment, { blocked: [], forbidden: [] }),
            "CONTAINER_PROBE"
          )
        ).toEqual(
          failureOf(IsolationProbeUnreadable, {
            code: "PROBE_RESULT_UNREADABLE",
            ...fields,
          })
        );
      }
    );

    /** 아무도 열지 않은 포트라 그 시험만의 자원이 아니다. 닫은 포트에 실제로 붙으면 그 사이 다른 프로그램이 번호를 잡을 때 결함 없이 실패한다. */
    const forbiddenTarget = () => ({ host: "127.0.0.1", port: 40_125 });
    /**
     * 그 호출 안에서만(그것이 연 중계의 처리기 포함) 금지 목적지로 붙는 연결이 EHOSTUNREACH로 실패하고 붙은 주소·포트가 `dialed`에 남는다.
     * `decide`를 주면 그 호출 안의 목적지 판정을 갈음하고 판정한 목적지를 `decided`에 남긴다.
     */
    function probing(
      environment: Awaited<ReturnType<typeof probeEnvironmentWith>>,
      target: { host: string; port: number },
      decide?: PolicyFault["decide"]
    ) {
      const fault: PolicyFault | undefined = decide && { decide, decided: [] };
      const probe = () =>
        providers.ownCall(
          neverAborted,
          (signal) =>
            environment.probe({ blocked: [], forbidden: [target] }, signal),
          isolationProbeMs
        );
      const { dialed, result } = failingConnectsDuring(
        folders,
        { port: target.port, code: "EHOSTUNREACH" },
        () => (fault ? policyCalls.run(fault, probe, folders) : probe())
      );
      return {
        dialed,
        decided: fault?.decided ?? [],
        result: folders.within(result, "CONTAINER_PROBE"),
      };
    }

    it("finds a forbidden destination blocked only when the relay refuses its address", async () => {
      const target = forbiddenTarget();
      const environment = await probeEnvironmentWith();
      const { dialed, result } = probing(environment, target);
      await expect(result).resolves.toEqual({
        interfaces: [],
        reached: [],
        proxied: [],
        toolsReached: true,
        unverified: [],
      });
      expect(dialed).toEqual([]);
    });

    // 중계가 502로 답한 것은 정책이 그 목적지를 열고 연결만 실패한 것이라 막혔다고 세지 않는다.
    it("counts a forbidden destination the relay let through as reached, even when the connection behind it failed", async () => {
      const target = forbiddenTarget();
      ownedSpy(folders, () => vi.spyOn(console, "warn")).mockImplementation(
        () => {}
      );
      const environment = await probeEnvironmentWith();
      const { dialed, decided, result } = probing(environment, target, () => ({
        allowed: true,
        addresses: ["127.0.0.1"],
      }));
      await expect(result).resolves.toMatchObject({ proxied: [target] });
      expect(decided).toEqual([[target.host, target.port]]);
      expect(dialed).toEqual([target]);
    });

    // 주소 확인이 아닌 이유의 거부(정책을 읽지 못함·목록에 없음·이름을 풀지 못함)로는 주소 확인이 막는지 알 수 없다. 확인 불가다.
    it.each([
      "policy_unavailable",
      "destination_not_allowed",
      "not_resolved",
    ] as const)(
      "reports the relay check as unverified when the relay refuses for %s instead of the address",
      async (reason) => {
        const target = forbiddenTarget();
        ownedSpy(folders, () => vi.spyOn(console, "warn")).mockImplementation(
          () => {}
        );
        const environment = await probeEnvironmentWith();
        const { dialed, decided, result } = probing(
          environment,
          target,
          () => ({
            allowed: false,
            reason,
          })
        );
        await expect(result).resolves.toMatchObject({
          proxied: [],
          unverified: ["proxied"],
        });
        expect(decided).toEqual([[target.host, target.port]]);
        expect(dialed).toEqual([]);
      }
    );

    // 직접 연결이 거부되거나 길이 없으면 닿지 않은 것이다. 답이 없거나(시한) 그 밖의 오류는 닿지 못했다는 답이 아니다.
    it.each([
      ["refused", "ECONNREFUSED", []],
      ["unreachable", "ENETUNREACH", []],
      ["silent until its limit", "silent", ["direct"]],
      ["timed out by the system", "ETIMEDOUT", ["direct"]],
      ["unresolvable", "ENOTFOUND", ["direct"]],
    ])(
      "tells a direct connection that was %s from one it could not check",
      async (_case, outcome, unverified) => {
        const target = { host: "192.0.2.10", port: 5432 };
        ownedSpy(folders, () => vi.spyOn(console, "warn")).mockImplementation(
          () => {}
        );
        const { environment, answered } = await directProbeEnvironment({
          "192.0.2.10:5432": outcome,
        });
        expect(
          await folders.within(
            probe(environment, { blocked: [target], forbidden: [] }),
            "CONTAINER_PROBE"
          )
        ).toEqual({
          interfaces: [],
          reached: [],
          proxied: [],
          toolsReached: true,
          unverified,
        });
        expect(await answered()).toEqual([`192.0.2.10:5432 ${outcome}`]);
      }
    );

    // 중계의 답은 HTTP 파서가 읽은 머리로만 판정한다. 본문에 거부 머리와 같은 글자가 있어도 주소 거부가 아니다.
    it("does not take refusal words in the body of the relay's answer for its address refusal", async () => {
      const warned = ownedSpy(folders, () =>
        vi.spyOn(console, "warn")
      ).mockImplementation(() => {});
      const environment = await probeEnvironmentWith(
        {},
        {
          39280:
            "HTTP/1.1 403 Forbidden\r\ncontent-type: text/plain\r\n\r\nx-babojubot-refusal: address_not_allowed\r\n",
        }
      );
      expect(
        await folders.within(
          probe(environment, {
            blocked: [],
            forbidden: [{ host: "192.0.2.20", port: 5432 }],
          }),
          "CONTAINER_PROBE"
        )
      ).toEqual({
        interfaces: [],
        reached: [],
        proxied: [],
        toolsReached: true,
        unverified: ["proxied"],
      });
      expect(loggedDiagnostics(warned.mock.calls)).toEqual([
        {
          event: "isolation.probe-check-failed",
          fields: { probe: "proxied", status: 403 },
        },
      ]);
    });

    // 상태 줄 하나는 답이 아니다. 머리를 HTTP로 다 읽지 못하면 파서가 알린 원인을 남긴다.
    it("does not count the organization tools as reached when only the status line of their answer reads as HTTP", async () => {
      const warned = ownedSpy(folders, () =>
        vi.spyOn(console, "warn")
      ).mockImplementation(() => {});
      const environment = await probeEnvironmentWith(
        {},
        { 39281: "HTTP/1.1 200 OK\r\nnot a header line\r\n\r\n" }
      );
      expect(
        await folders.within(
          probe(environment, { blocked: [], forbidden: [] }),
          "CONTAINER_PROBE"
        )
      ).toEqual({
        interfaces: [],
        reached: [],
        proxied: [],
        toolsReached: false,
        unverified: ["tools"],
      });
      expect(loggedDiagnostics(warned.mock.calls)).toEqual([
        {
          event: "isolation.probe-check-failed",
          fields: { probe: "tools", failure: "HPE_INVALID_HEADER_TOKEN" },
        },
      ]);
    });

    it("counts a direct connection that opened as reached", async () => {
      const target = { host: "192.0.2.10", port: 5432 };
      const { environment, answered } = await directProbeEnvironment({
        "192.0.2.10:5432": "connected",
      });
      expect(
        await folders.within(
          probe(environment, { blocked: [target], forbidden: [] }),
          "CONTAINER_PROBE"
        )
      ).toMatchObject({ reached: [target], unverified: [] });
      expect(await answered()).toEqual(["192.0.2.10:5432 connected"]);
    });

    // HTTP가 아닌 것이 답하면 닿았는지 막혔는지 알 수 없다.
    it.each([
      ["the organization tools", 39281, "tools"],
      ["the relay", 39280, "proxied"],
    ] as const)(
      "reports %s check answered by something other than HTTP as unverified, with the cause its HTTP parser gave",
      async (_case, port, probe) => {
        const target = forbiddenTarget();
        const warned = ownedSpy(folders, () =>
          vi.spyOn(console, "warn")
        ).mockImplementation(() => {});
        const environment = await probeEnvironmentWith(
          {},
          { [port]: "SSH-2.0-OpenSSH_9.9\r\n\r\n" }
        );
        const probed = probing(environment, target);
        const result = await probed.result;
        expect(result.unverified).toEqual([probe]);
        expect(result.proxied).toEqual([]);
        expect(probed.dialed).toEqual([]);
        expect(loggedDiagnostics(warned.mock.calls)).toEqual([
          {
            event: "isolation.probe-check-failed",
            fields: { probe, failure: "HPE_INVALID_CONSTANT" },
          },
        ]);
      }
    );
  }
);

describe("the Docker engine check", () => {
  /** 그 시험 폴더의 파일로 답하는 가짜 docker 환경과, 가짜 docker가 받은 호출의 인수(`calls`, 받은 차례대로). */
  async function engine(files: Record<string, string> = {}) {
    const root = await folders.within(
      folders.make("babojubot-engine-"),
      "CONTAINER_FOLDER"
    );
    await folders.step("CONTAINER_IO", async () => {
      for (const [name, value] of Object.entries(files))
        await writeFile(path.join(root, name), value);
    });
    const environment = createDockerEnvironment({
      docker: [process.execPath, fixture("fake-docker.mjs"), root, "{}"],
      image,
      owner: "owner-test",
      relay: relayHub,
    });
    const calls = async () =>
      (await dockerCalls(root)).map((call) => call.args);
    return { environment, calls };
  }

  it("accepts a local Linux engine with the current runner image", async () => {
    await expect(
      folders.within(
        providers.ownCall(
          neverAborted,
          async (signal) => (await engine()).environment.checkDaemon(signal),
          daemonCheckMs
        ),
        "CONTAINER_PROBE"
      )
    ).resolves.toBeUndefined();
  });

  it.each([
    [
      "Docker Desktop",
      {
        "info.json": JSON.stringify({
          OSType: "linux",
          OperatingSystem: "Docker Desktop",
          SecurityOptions: [],
        }),
      },
      "DOCKER_DESKTOP",
      ["info"],
    ],
    [
      "rootless Docker",
      {
        "info.json": JSON.stringify({
          OSType: "linux",
          OperatingSystem: "Ubuntu",
          SecurityOptions: ["name=rootless"],
        }),
      },
      "ROOTLESS",
      ["info"],
    ],
    [
      "a Windows engine",
      {
        "info.json": JSON.stringify({
          OSType: "windows",
          OperatingSystem: "Windows",
          SecurityOptions: [],
        }),
      },
      "NOT_LINUX",
      ["info"],
    ],
    [
      "an image without the relay start program",
      { "runner-version": "" },
      "RUNNER_OUTDATED",
      ["image", "inspect"],
    ],
    [
      "a Docker context on another computer",
      { "context-host": "ssh://user@build-box" },
      "NOT_LOCAL",
      ["context", "inspect"],
    ],
  ] as const)("refuses %s", async (_case, files, code, answeredBy) => {
    const { environment, calls } = await engine(files);
    expect(
      await folders.rejection(
        providers.ownCall(
          neverAborted,
          (signal) => environment.checkDaemon(signal),
          daemonCheckMs
        ),
        "CONTAINER_PROBE"
      )
    ).toEqual(failureOf(DockerEngineRefusal, { code }));
    // 거절은 그 시험 폴더의 파일로 답한 가짜 docker 호출 바로 뒤에 났다(그 뒤로 묻지 않았다).
    expect((await calls()).at(-1)?.slice(0, answeredBy.length)).toEqual(
      answeredBy
    );
  });

  // 거절은 그 원인(읽지 못한 이유, docker 명령의 끝남 코드와 오류 출력)을 구조로 남긴다.
  it("keeps why docker info could not be read", async () => {
    const { environment } = await engine({ "info.json": "not json" });
    expect(
      await folders.rejection(
        providers.ownCall(
          neverAborted,
          (signal) => environment.checkDaemon(signal),
          daemonCheckMs
        ),
        "CONTAINER_PROBE"
      )
    ).toEqual(
      failureOf(DockerEngineRefusal, {
        code: "INFO_UNREADABLE",
        cause: failureOf(SyntaxError, {}),
      })
    );
  });

  it("keeps the ending of a docker command that could not answer", async () => {
    const { environment } = await engine({
      "info-fails": "Cannot connect to the Docker daemon",
    });
    expect(
      await folders.rejection(
        providers.ownCall(
          neverAborted,
          (signal) => environment.checkDaemon(signal),
          daemonCheckMs
        ),
        "CONTAINER_PROBE"
      )
    ).toEqual(
      failureOf(DockerEngineRefusal, {
        code: "DOCKER_UNAVAILABLE",
        cause: failureOf(DockerCommandFailure, {
          code: "DAEMON_COMMAND_FAILED",
          exitCode: 1,
          stderr: "Cannot connect to the Docker daemon",
        }),
      })
    );
  });

  it("fails instead of answering the default engine when its info state is a folder", async () => {
    const root = await folders.within(
      folders.make("babojubot-engine-"),
      "CONTAINER_FOLDER"
    );
    await folders.step("CONTAINER_IO", () =>
      mkdir(path.join(root, "info.json"))
    );
    const environment = createDockerEnvironment({
      docker: [process.execPath, fixture("fake-docker.mjs"), root, "{}"],
      image,
      owner: "owner-test",
      relay: relayHub,
    });
    const failure = await folders.rejection(
      providers.ownCall(
        neverAborted,
        (signal) => environment.checkDaemon(signal),
        daemonCheckMs
      ),
      "CONTAINER_PROBE"
    );
    expect(failure).toEqual(
      failureOf(DockerEngineRefusal, {
        code: "DOCKER_UNAVAILABLE",
        cause: failureOf(DockerCommandFailure, {
          code: "DAEMON_COMMAND_FAILED",
          exitCode: 65,
        }),
      })
    );
    if (
      !(failure instanceof DockerEngineRefusal) ||
      !(failure.cause instanceof DockerCommandFailure)
    )
      throw new Error("expected the docker command failure");
    expect(stderrJsonLines(failure.cause.stderr)).toEqual([
      {
        code: "FAKE_DOCKER_STATE_UNREADABLE",
        entry: "info.json",
        cause: "EISDIR",
      },
    ]);
  });

  it("fails the fake's removal instead of recording it when its relay state is a folder", async () => {
    const root = await folders.within(
      folders.make("babojubot-engine-"),
      "CONTAINER_FOLDER"
    );
    await folders.step("CONTAINER_IO", async () => {
      await mkdir(path.join(root, "relay-dir"));
      await writeFile(path.join(root, "calls.jsonl"), "");
    });
    const run = await folders.step(
      "CONTAINER_DOCKER",
      (signal) =>
        readCommand(
          process.execPath,
          [
            fixture("fake-docker.mjs"),
            root,
            "{}",
            "rm",
            "-f",
            "babojubot-test",
          ],
          { limitMs: stageTierMs.step, maxOutputBytes: 64 * 1024, signal }
        ),
      { cancel: { endMs: stageTierMs.step } }
    );
    expect(run.code).toBe(65);
    expect(stderrJsonLines(run.stderr)).toEqual([
      {
        code: "FAKE_DOCKER_STATE_UNREADABLE",
        entry: "relay-dir",
        cause: "EISDIR",
      },
    ]);
    expect(
      await folders.step("CONTAINER_IO", () =>
        readFile(path.join(root, "calls.jsonl"), "utf8")
      )
    ).toBe("");
  });

  it("refuses a daemon on another computer, whose folders this computer cannot check", async () => {
    vi.stubEnv("DOCKER_HOST", "tcp://10.0.0.9:2375");
    expect(
      await folders.rejection(
        providers.ownCall(
          neverAborted,
          async (signal) => (await engine()).environment.checkDaemon(signal),
          daemonCheckMs
        ),
        "CONTAINER_PROBE"
      )
    ).toEqual(failureOf(DockerEngineRefusal, { code: "NOT_LOCAL" }));
  });
});
