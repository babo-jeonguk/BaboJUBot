import {
  listeningAddress,
  createLateWork,
  realClock,
} from "@babojubot/process";
import { lstat, mkdir, readFile, writeFile } from "node:fs/promises";
import http from "node:http";
import path from "node:path";
import {
  createAntigravityProvider,
  createCodexProvider,
  createRelayHub,
  type DockerEnvironment,
} from "@babojubot/runtime";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { CredentialRelayEndpoint } from "@babojubot/contracts";
import { present } from "@babojubot/contracts/testing";
import { grantedToken } from "@babojubot/runtime/testing";
import { createServerWork } from "./server-work.ts";
import {
  containerOwner,
  isolationCheckTimeoutMs,
  IsolationError,
  IsolationGate,
  relayResearch,
} from "./isolation.ts";
import { ServerOperationFailure } from "./server-operation-failure.ts";
import { testRunFolder } from "@babojubot/process/run-folder";
import { acquireListener } from "@babojubot/process/test-cleanup";
import {
  insideFolder,
  manualClock,
  watchDiagnostics,
  stageTierMs,
} from "@babojubot/process/test-support";
import { failureOf, testFolders } from "@babojubot/process/testing";
import { neverAborted } from "../test/support.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 시험이 연 격리 관문을 닫기까지. */
    ISOLATION_GATE_CLOSE: Record<string, never>;
    /** 격리 관문의 준비 확인(`readiness`)이 끝나기까지. */
    ISOLATION_READINESS: Record<string, never>;
    /** 격리 관문의 배치(`place`)가 끝나기까지. */
    ISOLATION_PLACE: Record<string, never>;
    /** 격리 관문이 남은 컨테이너를 지우기까지. */
    ISOLATION_REMOVE_ORPHANS: Record<string, never>;
    /** 서버가 센 일이 모두 끝나기까지. */
    ISOLATION_IDLE: Record<string, never>;
    /** 배치가 안전 확인을 기다리기 시작하기까지. */
    ISOLATION_PLACE_WAITING: Record<string, never>;
    /** 안전 확인의 시한이 걸리기까지. */
    ISOLATION_LIMIT_ARMED: Record<string, never>;
    /** 안전 확인이 데몬 점검을 부르기까지. */
    ISOLATION_DAEMON_CHECK_STARTED: Record<string, never>;
    /** 늦게 끝나는 데몬 점검이 끝나기까지. */
    ISOLATION_DAEMON_CHECK_ENDED: Record<string, never>;
    /** 어댑터의 연결 준비 확인(`checkReadiness`)이 끝나기까지. */
    ISOLATION_ADAPTER_READINESS: Record<string, never>;
    /** 이 컴퓨터의 중계 서버에 보내는 요청이 끝나기까지. */
    ISOLATION_RELAY_REQUEST: Record<string, never>;
    /** 연결 폴더에 다시 로그인하는 쓰기가 끝나기까지. */
    ISOLATION_LOGIN_WRITE: Record<string, never>;
    /** 시험이 로그인 파일과 자리를 읽어 확인하기까지. */
    ISOLATION_READ_CHECK: Record<string, never>;
  }
}

/**
 * 링크 만들기 거절(링크를 모르는 파일 시스템). 그 시험의 폴더(`in`, 시험이 만든 dataDir) 안에 링크를 만들면 그 오류(`error`)로 거절하고
 * 거절한 링크 경로를 `failedAt`에 남긴다. 제품은 그 폴더 이름으로 경로를 만든다. 비어 있거나 다른 폴더의 링크는 실제로 만든다.
 */
let refusal: { in: string; error: Error; failedAt: string[] } | null = null;
vi.mock("node:fs/promises", async (importOriginal) => {
  const actual = await importOriginal<typeof import("node:fs/promises")>();
  return {
    ...actual,
    symlink: (...args: Parameters<typeof actual.symlink>) => {
      const fault = refusal;
      const [, link] = args;
      if (fault?.in === undefined || !insideFolder(fault.in, String(link)))
        return actual.symlink(...args);
      fault.failedAt.push(String(link));
      return Promise.reject(fault.error);
    },
  };
});

const owner = testFolders({ tier: "process" });

beforeEach(() => {
  // 맨 먼저 맡겨 맨 나중에 돈다: 이 거절을 겪는 관문·서버·확인을 모두 놓은 뒤에 끈다(소유자는 늦게 얻은 것부터 놓는다).
  owner.restore(() => {
    refusal = null;
  }, "turning the link refusal off");
});

type GateOptions = ConstructorParameters<typeof IsolationGate>[0];
const ownedGate = ({
  lateWork = createLateWork({ clock: manualClock() }),
  clock = manualClock(),
  ...options
}: Omit<GateOptions, "lateWork" | "clock"> &
  Partial<Pick<GateOptions, "lateWork" | "clock">>) =>
  owner.acquire(
    () => new IsolationGate({ ...options, lateWork, clock }),
    (opened, deadline) =>
      deadline.within(opened.close(), "ISOLATION_GATE_CLOSE"),
    "the isolation gate"
  );

const limitArmed = (clock: ReturnType<typeof manualClock>) =>
  owner.step("ISOLATION_LIMIT_ARMED", () =>
    clock.whenScheduled(isolationCheckTimeoutMs)
  );

/** 기대한 거절을 값으로 받는다. */
const refusalFrom = (calling: () => Promise<unknown>) =>
  calling().then(
    () => undefined,
    (failure: unknown) => failure
  );

/** Docker가 응답하지 않는 환경. 받은 중단 신호도 따르지 않는다(끝난 시험 컨테이너를 지우는 중 등). */
const unresponsive: DockerEnvironment = {
  settings: {
    docker: ["docker"],
    image: "babojubot-runner-test",
    owner: "owner-test",
    lateWork: createLateWork({ clock: realClock }),
    relay: createRelayHub({
      recordHome: path.join(testRunFolder(), "relay-records"),
      clock: realClock,
    }),
  },
  checkDaemon: () => new Promise(() => {}),
  probe: () => new Promise(() => {}),
  async removeOrphans() {},
};

function relay(state: {
  verified: boolean;
  failed: boolean;
  readable?: boolean;
}) {
  const endpoint: CredentialRelayEndpoint & { recovered: number } = {
    recovered: 0,
    get verified() {
      return state.verified;
    },
    failed: () => state.failed,
    async recover() {
      endpoint.recovered++;
      if (state.readable) state.failed = false;
    },
    onFailure: () => () => {},
    handle: () => {},
  };
  return endpoint;
}
const verified = {
  isolatable: true,
  credentialRelay: relay({ verified: true, failed: false }),
};

describe("IsolationGate", () => {
  const noAnswer = () => new Error("docker does not answer");
  // 로그인 원본을 컨테이너에 넣지 않는다.
  it("refuses an isolated run whose connection has no verified credential relay, or whose relay failed until a different login can be read", async () => {
    const asked: string[] = [];
    const docker: DockerEnvironment = {
      ...unresponsive,
      async checkDaemon() {
        asked.push("checkDaemon");
      },
      // 복구 뒤의 안전 확인은 데몬 점검에 닿은 것까지만 본다.
      async probe() {
        throw noAnswer();
      },
    };
    const gate = ownedGate({
      docker,
      protectedPorts: () => [5432],
      readIsolated: async () => true,
      hostUrl: () => "http://127.0.0.1:1",
    });
    for (const target of [
      { isolatable: true },
      {
        isolatable: true,
        credentialRelay: relay({ verified: false, failed: false }),
      },
    ]) {
      await expect(
        owner.step("ISOLATION_READINESS", () =>
          gate.readiness(target, neverAborted)
        )
      ).resolves.toEqual({
        status: "not_ready",
        reason: "credential_relay_unverified",
      });
      const refused = await owner.step("ISOLATION_PLACE", () =>
        refusalFrom(() => gate.place(target))
      );
      expect(refused).toEqual(
        failureOf(IsolationError, { code: "credential_relay_unverified" })
      );
    }
    const state = { verified: true, failed: true, readable: false };
    const broken = { isolatable: true, credentialRelay: relay(state) };
    const brokenRefusal = await owner.step("ISOLATION_PLACE", () =>
      refusalFrom(() => gate.place(broken))
    );
    expect(brokenRefusal).toEqual(
      failureOf(IsolationError, { code: "credential_relay_failed" })
    );
    await expect(
      owner.step("ISOLATION_READINESS", () =>
        gate.readiness(broken, neverAborted)
      )
    ).resolves.toEqual({
      status: "not_ready",
      reason: "credential_relay_failed",
    });
    expect(broken.credentialRelay.recovered).toBe(1);
    expect(asked).toEqual([]);
    state.readable = true;
    await owner.step("ISOLATION_READINESS", () =>
      gate.readiness(broken, neverAborted)
    );
    expect(state.failed).toBe(false);
    expect(asked).toEqual(["checkDaemon"]);
    const off = ownedGate({
      docker,
      protectedPorts: () => [5432],
      readIsolated: async () => false,
      hostUrl: () => "http://127.0.0.1:1",
    });
    await expect(
      owner.step("ISOLATION_PLACE", () => off.place({ isolatable: true }))
    ).resolves.toEqual({
      execution: "host",
      toolsBaseUrl: "http://127.0.0.1:1",
    });
    await owner.end(off);
  });

  // 남은 폴더를 지울지는 이 답이 정한다. Windows에서는 격리 실행이 컨테이너를 띄우지 않으므로 묻지 않는다(docs/providers.md#isolated-execution).
  it.each([
    {
      platform: "win32",
      answer: async () => {},
      cleared: "unchecked",
      logged: [],
      times: 0,
    },
    {
      platform: "linux",
      answer: async () => {},
      cleared: "confirmed",
      logged: [],
      times: 1,
    },
    {
      platform: "linux",
      answer: async () => {
        throw noAnswer();
      },
      cleared: "failed",
      logged: ["isolation.leftover-containers-kept"],
      times: 1,
    },
  ] as const)(
    "on $platform tells the start that leftover containers are $cleared",
    async ({ platform, answer, cleared, logged, times }) => {
      const warned = watchDiagnostics(owner, "warn");
      const removeOrphans = vi.fn(answer);
      const gate = ownedGate({
        docker: { ...unresponsive, removeOrphans },
        protectedPorts: () => [5432],
        readIsolated: async () => true,
        hostUrl: () => "http://127.0.0.1:1",
        platform,
      });
      expect(
        await owner.step("ISOLATION_REMOVE_ORPHANS", () => gate.removeOrphans())
      ).toBe(cleared);
      expect(removeOrphans).toHaveBeenCalledTimes(times);
      expect(warned.seen().map(({ event }) => event)).toEqual(logged);
    }
  );

  // Windows는 Docker 격리를 지원하지 않는다(docs/providers.md#isolated-execution).
  it("treats isolation as unavailable on Windows without asking Docker, and starts no run", async () => {
    const asked: string[] = [];
    const docker: DockerEnvironment = {
      ...unresponsive,
      async checkDaemon() {
        asked.push("checkDaemon");
      },
      async probe() {
        asked.push("probe");
        return {
          interfaces: [],
          reached: [],
          proxied: [],
          toolsReached: true,
          unverified: [],
        };
      },
    };
    const gate = ownedGate({
      docker,
      protectedPorts: () => [5432],
      readIsolated: async () => true,
      hostUrl: () => "http://127.0.0.1:1",
      platform: "win32",
    });
    await expect(
      owner.step("ISOLATION_READINESS", () =>
        gate.readiness(verified, neverAborted)
      )
    ).resolves.toEqual({
      status: "not_ready",
      reason: "isolation_unavailable",
    });
    const refused = await owner.step("ISOLATION_PLACE", () =>
      refusalFrom(() => gate.place(verified))
    );
    expect(refused).toEqual(
      failureOf(IsolationError, { code: "isolation_unavailable" })
    );
    expect(asked).toEqual([]);
    const off = ownedGate({
      docker,
      protectedPorts: () => [5432],
      readIsolated: async () => false,
      hostUrl: () => "http://127.0.0.1:1",
      platform: "win32",
    });
    await expect(
      owner.step("ISOLATION_PLACE", () => off.place(verified))
    ).resolves.toEqual({
      execution: "host",
      toolsBaseUrl: "http://127.0.0.1:1",
    });
    await owner.end(off);
  });

  it("tells a run that waits for an unfinished safety check, and not one whose result is already decided", async () => {
    // 끝나지 않는 확인이 제 시한이 아니라 닫기로 끝나게 시계는 움직이지 않는다.
    const clock = manualClock();
    const gate = ownedGate({
      clock,
      docker: unresponsive,
      protectedPorts: () => [5432],
      readIsolated: async () => true,
      hostUrl: () => "http://127.0.0.1:1",
    });
    const waitingArrived = owner.signal();
    const waiting = vi.fn(() => waitingArrived.fire());
    const placing = owner.acquire(
      () => gate.place(verified, waiting),
      "ends by itself",
      "the placement waiting for the safety check"
    );
    await owner.wait(waitingArrived.arrived, "ISOLATION_PLACE_WAITING", {
      unless: placing,
    });
    expect(waiting).toHaveBeenCalledTimes(1);
    await limitArmed(clock);
    // 닫으면 확인이 끝나 격리 환경 없음이 된다.
    await owner.end(gate);
    expect(await owner.rejection(placing, "ISOLATION_PLACE")).toEqual(
      failureOf(IsolationError, { code: "isolation_unavailable" })
    );
    expect(clock.scheduled()).toEqual([]);
    // Windows는 Docker를 부르지 않고 바로 정하므로 기다림이 없다.
    const windows = ownedGate({
      docker: unresponsive,
      protectedPorts: () => [5432],
      readIsolated: async () => true,
      hostUrl: () => "http://127.0.0.1:1",
      platform: "win32",
    });
    const immediate = vi.fn();
    const windowsRefusal = await owner.step("ISOLATION_PLACE", () =>
      refusalFrom(() => windows.place(verified, immediate))
    );
    expect(windowsRefusal).toEqual(
      failureOf(IsolationError, { code: "isolation_unavailable" })
    );
    expect(immediate).not.toHaveBeenCalled();
    await owner.end(windows);
  });

  it("decides that the environment is unavailable when the safety check does not finish within its time", async () => {
    const errors = watchDiagnostics(owner, "error");
    const clock = manualClock();
    let stopped: AbortSignal | undefined;
    const gate = ownedGate({
      docker: {
        ...unresponsive,
        checkDaemon(signal) {
          stopped = signal;
          return new Promise(() => {});
        },
      },
      protectedPorts: () => [5432],
      readIsolated: async () => true,
      hostUrl: () => "http://127.0.0.1:1",
      clock,
    });
    const pending = owner.acquire(
      () => gate.readiness(verified, neverAborted),
      "ends by itself",
      "the readiness past its limit"
    );
    await limitArmed(clock);
    clock.advance(isolationCheckTimeoutMs);
    await expect(owner.within(pending, "ISOLATION_READINESS")).resolves.toEqual(
      {
        status: "not_ready",
        reason: "isolation_unavailable",
      }
    );
    expect(stopped?.reason).toEqual(
      failureOf(ServerOperationFailure, { code: "ISOLATION_CHECK_TIMED_OUT" })
    );
    expect(errors.seen()).toEqual([
      {
        event: "isolation.safety-check-timeout",
        fields: { timeoutMs: isolationCheckTimeoutMs },
        cause: "ISOLATION_CHECK_TIMED_OUT",
      },
    ]);
    const refused = await owner.step("ISOLATION_PLACE", () =>
      refusalFrom(() => gate.place(verified))
    );
    expect(refused).toEqual(
      failureOf(IsolationError, { code: "isolation_unavailable" })
    );
  });

  it("reads nothing more for a readiness once its signal stops", async () => {
    const stop = new AbortController();
    const broken = {
      isolatable: true,
      credentialRelay: relay({ verified: true, failed: true }),
    };
    let reads = 0;
    let asked = 0;
    const gate = ownedGate({
      docker: {
        ...unresponsive,
        async checkDaemon() {
          asked++;
        },
      },
      protectedPorts: () => [5432],
      readIsolated: async () => {
        reads++;
        stop.abort();
        return true;
      },
      hostUrl: () => "http://127.0.0.1:1",
    });
    for (let round = 0; round < 2; round++)
      expect(
        await owner.step("ISOLATION_READINESS", () =>
          gate.readiness(broken, stop.signal)
        )
      ).toEqual({ status: "unknown", reason: "check_failed" });
    expect({
      reads,
      asked,
      recovered: broken.credentialRelay.recovered,
    }).toEqual({ reads: 1, asked: 0, recovered: 0 });
  });

  it("ends a safety check still running when it closes and checks nothing afterwards", async () => {
    let asked = 0;
    const finished = owner.gate();
    const calledCheck = owner.signal();
    const checkEnded = owner.signal();
    let stopped: AbortSignal | undefined;
    const order: string[] = [];
    // 받은 중단 신호를 따르지 않고 늦게 끝나는 Docker.
    const slow: DockerEnvironment = {
      ...unresponsive,
      async checkDaemon(signal) {
        asked++;
        stopped = signal;
        calledCheck.fire();
        await finished.wait(neverAborted);
        order.push("checked");
        checkEnded.fire();
      },
      async probe() {
        return {
          interfaces: [],
          reached: [],
          proxied: [],
          toolsReached: true,
          unverified: [],
        };
      },
    };
    const errors = watchDiagnostics(owner, "error");
    const lateWork = createLateWork({ clock: manualClock() });
    // 확인이 제 시한이 아니라 닫기로 끝나게 시계는 움직이지 않는다.
    const clock = manualClock();
    const gate = ownedGate({
      clock,
      docker: slow,
      protectedPorts: () => [5432],
      readIsolated: async () => true,
      hostUrl: () => "http://127.0.0.1:1",
      lateWork,
    });
    const pending = owner.acquire(
      () => gate.readiness(verified, neverAborted),
      "ends by itself",
      "the readiness waiting for the daemon check"
    );
    await owner.wait(calledCheck.arrived, "ISOLATION_DAEMON_CHECK_STARTED", {
      unless: pending,
    });
    await limitArmed(clock);
    await owner.end(gate);
    await expect(owner.within(pending, "ISOLATION_READINESS")).resolves.toEqual(
      {
        status: "not_ready",
        reason: "isolation_unavailable",
      }
    );
    expect(stopped?.reason).toEqual(
      failureOf(ServerOperationFailure, { code: "ISOLATION_GATE_CLOSED" })
    );
    // 결과는 정했지만 확인은 아직 돈다. 서버의 닫기는 그 끝을 기다린다.
    const ended = owner.observe(
      lateWork.ended().then((left) => order.push(`ended ${left.length}`)),
      "the end of the late check"
    );
    finished.open();
    await owner.wait(checkEnded.arrived, "ISOLATION_DAEMON_CHECK_ENDED");
    await owner.wait(ended, "ISOLATION_DAEMON_CHECK_ENDED");
    expect(order).toEqual(["checked", "ended 0"]);
    expect(errors.seen()).toEqual([]);
    gate.invalidate();
    await expect(
      owner.step("ISOLATION_READINESS", () =>
        gate.readiness(verified, neverAborted)
      )
    ).resolves.toEqual({
      status: "not_ready",
      reason: "isolation_unavailable",
    });
    expect(asked).toBe(1);
  });

  it.each([
    [
      "the relay opened the user API",
      { proxied: [{ host: "127.0.0.1", port: 5432 }] },
      { proxied: ["127.0.0.1:5432"] },
    ],
    [
      "the container has a network device",
      { interfaces: ["eth0"] },
      { interfaces: 1 },
    ],
    [
      "the container reached this computer directly",
      { reached: [{ host: "127.0.0.1", port: 5432 }] },
      { reached: ["127.0.0.1:5432"] },
    ],
    [
      "the container names a destination it was not given",
      { reached: [{ host: "not-asked.example", port: 5432 }] },
      { notAsked: 1 },
    ],
  ])("finds the environment unsafe when %s", async (_case, found, logged) => {
    const errors = watchDiagnostics(owner, "error");
    const gate = ownedGate({
      docker: {
        ...unresponsive,
        async checkDaemon() {},
        async probe() {
          return {
            interfaces: [],
            reached: [],
            proxied: [],
            toolsReached: true,
            unverified: [],
            ...found,
          };
        },
      },
      protectedPorts: () => [5432],
      readIsolated: async () => true,
      hostUrl: () => "http://127.0.0.1:1",
    });
    await expect(
      owner.step("ISOLATION_READINESS", () =>
        gate.readiness(verified, neverAborted)
      )
    ).resolves.toEqual({
      status: "not_ready",
      reason: "isolation_unsafe",
    });
    expect(errors.seen()).toEqual([
      {
        event: "isolation.environment-unsafe",
        fields: {
          interfaces: 0,
          reached: [],
          proxied: [],
          notAsked: 0,
          ...logged,
        },
      },
    ]);
  });

  // 끝까지 확인하지 못한 검사가 있으면 결과를 모르는 것이다. 모를 때 안전한 쪽은 "안전"이 아니라 "확인 불가"다
  // (OWASP Fail Securely).
  it("finds the environment unavailable when a check could not be completed, even with nothing reached and the tools relay reached", async () => {
    const gate = ownedGate({
      docker: {
        ...unresponsive,
        async checkDaemon() {},
        async probe() {
          return {
            interfaces: [],
            reached: [],
            proxied: [],
            toolsReached: true,
            unverified: ["proxied"],
          };
        },
      },
      protectedPorts: () => [5432],
      readIsolated: async () => true,
      hostUrl: () => "http://127.0.0.1:1",
    });
    await expect(
      owner.step("ISOLATION_READINESS", () =>
        gate.readiness(verified, neverAborted)
      )
    ).resolves.toEqual({
      status: "not_ready",
      reason: "isolation_unavailable",
    });
  });

  it("finds the environment unavailable when the tools relay is not reached (positive control)", async () => {
    const errors = watchDiagnostics(owner, "error");
    const gate = ownedGate({
      docker: {
        ...unresponsive,
        async checkDaemon() {},
        async probe() {
          return {
            interfaces: [],
            reached: [],
            proxied: [],
            toolsReached: false,
            unverified: [],
          };
        },
      },
      protectedPorts: () => [5432],
      readIsolated: async () => true,
      hostUrl: () => "http://127.0.0.1:1",
    });
    await expect(
      owner.step("ISOLATION_READINESS", () =>
        gate.readiness(verified, neverAborted)
      )
    ).resolves.toEqual({
      status: "not_ready",
      reason: "isolation_unavailable",
    });
    expect(errors.seen()).toEqual([{ event: "isolation.tools-unreachable" }]);
  });
});

// 링크를 만들 수 없는 컴퓨터에서도 로그인을 고친 뒤의 준비 확인이 중계 실패를 푼다. 중계는 이 컴퓨터의 실행이 읽는 로그인을 읽는다.
describe.each([
  {
    name: "Codex",
    id: "codex",
    create: createCodexProvider,
    place: ["auth.json"],
    login: JSON.stringify({
      tokens: { access_token: "fixed-access", account_id: "fixed-account" },
    }),
    route: "/responses",
  },
  {
    name: "Antigravity",
    id: "antigravity",
    create: createAntigravityProvider,
    place: [".gemini", "antigravity-cli", "antigravity-oauth-token"],
    login: JSON.stringify({
      token: {
        access_token: "fixed-access",
        expiry: new Date(Date.now() + 3_600_000).toISOString(),
      },
    }),
    route: "/v1internal:streamGenerateContent",
  },
])(
  "readiness of a $name connection on a machine that cannot create links",
  (connection) => {
    const safe: DockerEnvironment = {
      ...unresponsive,
      async checkDaemon() {},
      async probe() {
        return {
          interfaces: [],
          reached: [],
          proxied: [],
          toolsReached: true,
          unverified: [],
        };
      },
    };
    /** 연결 확인은 dataDir 안의 로그인 자리를 준비하고 프로그램을 띄워 본다. */
    const checkedReadiness = (provider: {
      adapter: { checkReadiness(signal: AbortSignal): Promise<unknown> };
    }) =>
      owner.step(
        "ISOLATION_ADAPTER_READINESS",
        (signal) => provider.adapter.checkReadiness(signal),
        { cap: stageTierMs.boot, cancel: { endMs: stageTierMs.step } }
      );
    async function failedRelay() {
      const dataDir = await owner.within(
        owner.make("babojubot-gate-"),
        "SERVER_WORKSPACE"
      );
      const server = await acquireListener(
        owner,
        () => http.createServer((_req, res) => res.writeHead(200).end()),
        { port: 0, host: "127.0.0.1" },
        "the upstream server"
      );
      const provider = connection.create({
        dataDir,
        // 연결 확인은 프로그램을 띄우지 못하고(없는 프로그램) 끝난다. 로그인 자리 준비는 그 앞에서 한다.
        command: [path.join(dataDir, "no-such-program")],
        relay: {
          upstream: `http://127.0.0.1:${listeningAddress(server).port}`,
          verified: true,
        },
        clock: realClock,
        now: () => new Date(),
      });
      const credentialRelay = present(
        provider.credentialRelay,
        "the relay of the connection"
      );
      const target = { isolatable: true, credentialRelay };
      const gate = ownedGate({
        docker: safe,
        protectedPorts: () => [5432],
        readIsolated: async () => true,
        hostUrl: () => "http://127.0.0.1:1",
      });
      const fault = {
        in: dataDir,
        error: Object.assign(new Error("EOPNOTSUPP: cannot link"), {
          code: "EOPNOTSUPP",
        }),
        failedAt: [] as string[],
      };
      refusal = fault;
      const folder = path.join(dataDir, "providers", connection.id);
      // 링크를 만들 수 없다는 것은 연결 확인이 로그인 자리를 준비할 때 드러난다(아래 중계·관문·배치는 링크를 시도하지 않는다).
      // 확인은 거절당하면 연결 폴더의 자리를 쓰고, 옮길 로그인이 아직 없어 그 자리는 빈 채로 남아 뒤에 쓰는 로그인은 보통 파일이다.
      // 거절이 그 자리의 폴더에서 났는지는 대역이 받은 정확한 경로로 본다.
      await checkedReadiness(provider);
      expect([
        ...new Set(fault.failedAt.map((link) => path.dirname(link))),
      ]).toEqual([path.dirname(path.join(folder, ...connection.place))]);
      // 로그인이 어디에도 없다. 격리 실행의 모델 요청이 중계 실패로 끝난다. 아래 세 단언(중계 503, 관문의 credential_relay_failed,
      // 배치 거절)은 이 로그인 없음을 본다. 링크 거절 때문에 나는 것이 아니다(거절은 옮길 로그인이 없어 바꾼 것이 없다).
      const relayServer = await acquireListener(
        owner,
        () => http.createServer((req, res) => credentialRelay.handle(req, res)),
        { port: 0, host: "127.0.0.1" },
        "the relay server"
      );
      const token = grantedToken(
        credentialRelay,
        {
          signal: neverAborted,
          organizationId: crypto.randomUUID(),
          runId: crypto.randomUUID(),
        },
        "the relay of the connection"
      );
      const port = listeningAddress(relayServer).port;
      const refused = await owner.step(
        "ISOLATION_RELAY_REQUEST",
        async (signal) => {
          const res = await fetch(
            `http://127.0.0.1:${port}${connection.route}`,
            {
              method: "POST",
              headers: { authorization: `Bearer ${token}` },
              body: "{}",
              signal,
            }
          );
          return { status: res.status, body: await res.json() };
        },
        { cancel: { endMs: stageTierMs.step } }
      );
      expect(refused).toMatchObject({
        status: 503,
        body: { error: { code: "relay_unavailable" } },
      });
      await expect(
        owner.step("ISOLATION_READINESS", () =>
          gate.readiness(target, neverAborted)
        )
      ).resolves.toEqual({
        status: "not_ready",
        reason: "credential_relay_failed",
      });
      const placeRefusal = await owner.step("ISOLATION_PLACE", () =>
        refusalFrom(() => gate.place(target))
      );
      expect(placeRefusal).toEqual(
        failureOf(IsolationError, { code: "credential_relay_failed" })
      );
      // 이 문장은 실행 시도의 실패 문장으로 그대로 보인다(dispatcher가 격리 거절의 message를 옮긴다).
      expect(placeRefusal).toHaveProperty(
        "message",
        "인증 중계가 연결의 로그인을 쓰지 못해 실행하지 않았습니다. 로그인을 고친 뒤 준비 상태를 다시 확인하세요."
      );
      const place = path.join(folder, ...connection.place);
      /** 다시 로그인한다. 로그인 명령은 연결 폴더에서 돌아 그 자리에 보통 파일로 쓴다(앞의 거절로 그 자리는 링크가 아니다). */
      const logIn = () =>
        owner.step("ISOLATION_LOGIN_WRITE", async () => {
          await mkdir(path.dirname(place), { recursive: true });
          await writeFile(place, connection.login, { mode: 0o600 });
        });
      const original = path.join(
        folder,
        "login",
        present(connection.place.at(-1), "the login file's name")
      );
      return { target, logIn, provider, original, place, gate };
    }

    it("clears the relay failure on the check after logging in again at the connection folder's place, which stays a regular file with no login at the login folder, and lets the next isolated run start", async () => {
      const { target, logIn, original, place, gate } = await failedRelay();
      // 링크 거절의 결과: 그 자리는 링크가 아니어서 다시 로그인한 파일이 그 자리의 보통 파일로 남고 원본으로 흘러가지 않는다. 링크를
      // 만들 수 있었다면 연결 확인이 그 자리를 원본을 가리키는 링크로 두어 로그인이 원본에 쓰인다. 원본이 없으므로 중계는 연결 폴더의
      // 자리를 읽어 회복하고, 회복과 배치 뒤에도 로그인은 그 자리에만 있다.
      await logIn();
      await expect(
        owner.step("ISOLATION_READINESS", () =>
          gate.readiness(target, neverAborted)
        )
      ).resolves.toBeNull();
      await expect(
        owner.step("ISOLATION_PLACE", () => gate.place(target))
      ).resolves.toMatchObject({
        execution: "container",
      });
      const { placeIsFile, missing } = await owner.step(
        "ISOLATION_READ_CHECK",
        async () => {
          return {
            placeIsFile: (await lstat(place)).isFile(),
            missing: await lstat(original).then(
              () => undefined,
              (failure: unknown) => failure
            ),
          };
        }
      );
      expect(placeIsFile).toBe(true);
      expect(missing).toBeInstanceOf(Error);
      expect(missing).toMatchObject({
        code: "ENOENT",
        syscall: "lstat",
        path: original,
      });
    });

    it("clears the relay failure on the first check after links become possible, and keeps it clear once the check moves the login from the connection folder's place to the login folder", async () => {
      const { target, logIn, provider, original, gate } = await failedRelay();
      await logIn();
      refusal = null;
      // 준비 확인은 격리 관문(중계 복구)을 먼저 보고 그다음 연결을 확인한다. 링크를 만들 수 있게 된 연결 확인이 연결 폴더 자리의 보통
      // 파일(링크를 만들 수 없던 동안 쓴 로그인)을 원본 자리로 옮기고 그 자리를 원본을 가리키는 링크로 둔다.
      await expect(
        owner.step("ISOLATION_READINESS", () =>
          gate.readiness(target, neverAborted)
        )
      ).resolves.toBeNull();
      await checkedReadiness(provider);
      const stored = await owner.step("ISOLATION_READ_CHECK", () =>
        readFile(original, "utf8")
      );
      expect(stored).toBe(connection.login);
      await expect(
        owner.step("ISOLATION_READINESS", () =>
          gate.readiness(target, neverAborted)
        )
      ).resolves.toBeNull();
      await expect(
        owner.step("ISOLATION_PLACE", () => gate.place(target))
      ).resolves.toMatchObject({
        execution: "container",
      });
    });
  }
);

// 주인 표식은 제품 폴더 절대 경로의 SHA-256 앞 16자다. 기대값은 같은 함수가 아니라 셸에서 따로 계산했다:
// `printf '%s' '/srv/babojubot' | sha256sum`, `printf '%s' 'C:\Users\research\.babojubot' | sha256sum`.
// 서버 시작 시험(test/main.test.ts)은 이렇게 고정한 이 함수로 그 서버의 주인을 정한다.
it("names a product folder's containers by the first 16 characters of the SHA-256 of its path", () => {
  expect(containerOwner("/srv/babojubot")).toBe("dd9c37f4a36a85b3");
  expect(containerOwner("C:\\Users\\research\\.babojubot")).toBe(
    "acc4f2ce6e6d3f88"
  );
});

it("answers a failed policy lookup, and tells of it, before the server counts it as done", async () => {
  const injected = Object.assign(new Error("db down"), { code: "DB_DOWN" });
  const warned = watchDiagnostics(owner, "warn");
  const work = createServerWork({ clock: realClock });
  const research = relayResearch(work, async () => {
    throw injected;
  });
  const [answer, toldWhenIdle] = await owner.step("ISOLATION_IDLE", () =>
    Promise.all([
      research({ organizationId: "organization" }),
      work.idle().then(() => warned.seen()),
    ])
  );
  expect(answer).toBe("unreadable");
  expect(toldWhenIdle).toEqual([
    {
      event: "isolation.destinations-unread",
      fields: { organizationId: "organization" },
      cause: "DB_DOWN",
    },
  ]);
});
