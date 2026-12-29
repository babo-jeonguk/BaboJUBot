import { createHash } from "node:crypto";
import os from "node:os";
import {
  normalizeHost,
  orIfProbeFailed,
  type Destination,
  type Execution,
  type ProviderConnection,
  type ProviderReadinessCheck,
  type SessionState,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import type { PlacedSession } from "@babojubot/core";
import {
  containerToolsOrigin,
  type ContainersCleared,
  type DockerEnvironment,
  type RelayHooks,
} from "@babojubot/runtime";
import type { LateWork } from "@babojubot/process";
import { authority } from "./request-source.ts";
import { ServerOperationFailure } from "./server-operation-failure.ts";
import { track, type ServerWork } from "./server-work.ts";

/** 같은 Docker를 쓰는 다른 제품 폴더의 컨테이너는 이 값이 달라 건드리지 않는다. */
export function containerOwner(productHome: string): string {
  return createHash("sha256").update(productHome).digest("hex").slice(0, 16);
}

type IsolationRefusal =
  | "credential_relay_unverified"
  | "credential_relay_failed"
  | "isolation_unavailable"
  | "isolation_unsafe";

const isolationRefusalText: Record<IsolationRefusal, string> = {
  credential_relay_unverified:
    "이 프로바이더 연결은 격리 실행에서 쓸 인증 중계가 아직 검증되지 않아 실행하지 않았습니다.",
  credential_relay_failed:
    "인증 중계가 연결의 로그인을 쓰지 못해 실행하지 않았습니다. 로그인을 고친 뒤 준비 상태를 다시 확인하세요.",
  isolation_unavailable:
    "격리 실행 환경이 안전한지 확인하지 못해 실행하지 않았습니다.",
  isolation_unsafe:
    "격리 실행 환경이 안전한지 확인하지 못해 실행하지 않았습니다.",
};

/** 제품이 쓴 안내라 실행 시도의 실패 문장으로 그대로 보인다. `code`는 준비 상태가 쓰는 같은 이유 값이다. */
export class IsolationError extends Error {
  override readonly name = "IsolationError";
  readonly code: IsolationRefusal;
  constructor(code: IsolationRefusal) {
    super(isolationRefusalText[code]);
    this.code = code;
  }
}

export type Placement = Readonly<{
  execution: Execution;
  toolsBaseUrl: string;
}>;

/** 다른 실행 방식이 만든 세션은 그 방식의 제품 홈에 있어 잇지 않는다. */
export const sessionIn = (
  execution: Execution,
  session: PlacedSession | null
): SessionState | null =>
  session?.execution === execution ? session.state : null;

export type IsolationTarget = Pick<
  ProviderConnection,
  "isolatable" | "credentialRelay"
>;

/** 로그인 원본은 컨테이너에 넣지 않으므로, 중계가 없거나 검증되지 않았으면 다른 경로로 원본을 넘기지 않고 실행하지 않는다. */
function relayRefusal(
  target: IsolationTarget
): "credential_relay_unverified" | "credential_relay_failed" | null {
  const relay = target.credentialRelay;
  if (!relay?.verified) return "credential_relay_unverified";
  if (relay.failed()) return "credential_relay_failed";
  return null;
}

type Safety =
  | { status: "safe"; toolsBaseUrl: string }
  | { status: "unsafe" | "unavailable" };

export const isolationCheckTimeoutMs = 60_000;

/** 확인은 한 번 하고 결과를 나눠 쓰며 준비 확인을 다시 할 때 새로 한다. 닫으면 진행 중인 확인을 끝내고 그 뒤로는 확인하지 않는다. */
export class IsolationGate {
  readonly #docker: DockerEnvironment | undefined;
  readonly #protectedPorts: () => number[];
  readonly #readIsolated: () => Promise<boolean>;
  readonly #hostUrl: () => string;
  readonly #timeoutMs: number;
  readonly #windows: boolean;
  readonly #lateWork: LateWork;
  readonly #lifetime = new AbortController();
  #current: Promise<Safety> | undefined;
  /** 아직 없는 확인을 기다리는 실행 시도만 진행 문구를 남긴다. */
  readonly #settled = new WeakSet<Promise<Safety>>();

  constructor(options: {
    docker: DockerEnvironment | undefined;
    /** 사용자 API 포트는 listen 뒤에 정해지므로 부를 때 읽는다. */
    protectedPorts: () => number[];
    readIsolated: () => Promise<boolean>;
    hostUrl: () => string;
    lateWork: LateWork;
    /** 넘으면 격리 환경 없음이다. */
    timeoutMs?: number;
    platform?: NodeJS.Platform;
  }) {
    this.#docker = options.docker;
    this.#protectedPorts = options.protectedPorts;
    this.#readIsolated = options.readIsolated;
    this.#hostUrl = options.hostUrl;
    this.#lateWork = options.lateWork;
    this.#timeoutMs = options.timeoutMs ?? isolationCheckTimeoutMs;
    this.#windows = (options.platform ?? process.platform) === "win32";
  }

  check(): Promise<Safety> {
    if (this.#current) return this.#current;
    // Docker를 부르지 않는 결과(Docker 없음·Windows·닫힘)는 바로 정해져 기다림이 없다.
    const immediate =
      !this.#docker || this.#windows || this.#lifetime.signal.aborted;
    const current = Promise.withResolvers<Safety>();
    const checking: Promise<Safety> = immediate
      ? current.promise
      : current.promise.finally(() => this.#settled.add(checking));
    if (immediate) this.#settled.add(checking);
    // 확인을 시작하기 전에 진행 중인 확인으로 둔다. 시작하는 사이 다시 불려도 같은 확인을 받는다.
    this.#current = checking;
    current.resolve(this.#probe());
    return checking;
  }

  invalidate(): void {
    this.#current = undefined;
  }

  /** `waiting`은 아직 끝나지 않은 안전 확인을 기다리게 될 때 한 번 부른다. */
  async place(
    target: IsolationTarget | undefined,
    waiting?: () => void
  ): Promise<Placement> {
    if (target?.isolatable !== true || !(await this.#readIsolated()))
      return { execution: "host", toolsBaseUrl: this.#hostUrl() };
    const refusal = relayRefusal(target);
    if (refusal) throw new IsolationError(refusal);
    const checking = this.check();
    if (!this.#settled.has(checking)) waiting?.();
    const safety = await checking;
    switch (safety.status) {
      case "safe":
        return { execution: "container", toolsBaseUrl: safety.toolsBaseUrl };
      // 확인하지 못한 것은 다음 실행 시도 때 다시 본다. 안전하지 않다는 결과는 다음 준비 확인까지 둔다.
      case "unavailable":
        this.invalidate();
        break;
      case "unsafe":
        break;
    }
    throw new IsolationError(
      safety.status === "unsafe" ? "isolation_unsafe" : "isolation_unavailable"
    );
  }

  /**
   * 중계가 실패 상태면 로그인을 다시 읽어 보고, 실패할 때와 다른 로그인이 읽히면 풀어 준다(로그인을 고친 뒤의 확인이 복구 경로다).
   * `signal`이 멈춘 뒤에는 다음 단계를 시작하지 않는다: 기다리는 쪽이 떠났고 DB가 닫혔을 수 있다.
   */
  async readiness(
    target: IsolationTarget | undefined,
    signal: AbortSignal
  ): Promise<ProviderReadinessCheck | null> {
    const stopped = { status: "unknown", reason: "check_failed" } as const;
    if (signal.aborted) return stopped;
    if (target?.isolatable !== true || !(await this.#readIsolated()))
      return null;
    if (signal.aborted) return stopped;
    if (target.credentialRelay?.failed())
      await target.credentialRelay.recover();
    if (signal.aborted) return stopped;
    const refusal = relayRefusal(target);
    if (refusal) return { status: "not_ready", reason: refusal };
    const safety = await this.check();
    switch (safety.status) {
      case "safe":
        return null;
      case "unsafe":
        return {
          status: "not_ready",
          reason: "isolation_unsafe",
        };
      case "unavailable":
        return {
          status: "not_ready",
          reason: "isolation_unavailable",
        };
    }
  }

  /** 확인의 결과는 시한 안에, 또는 관문을 닫으면 바로 정한다. Docker가 늦게 끝내는 일(시험 컨테이너 제거 등)을 기다리지 않는다. */
  async #probe(): Promise<Safety> {
    const docker = this.#docker;
    if (!docker || this.#windows || this.#lifetime.signal.aborted)
      return { status: "unavailable" };
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    let closed: (() => void) | undefined;
    const ended = new Promise<Safety>((resolve) => {
      const end = (reason: Error) => {
        controller.abort(reason);
        resolve({ status: "unavailable" });
      };
      timer = setTimeout(() => {
        const timedOut = new ServerOperationFailure(
          "ISOLATION_CHECK_TIMED_OUT",
          "isolation safety check timed out"
        );
        diagnostic(
          "error",
          "isolation.safety-check-timeout",
          "the safety check did not finish in time",
          { fields: { timeoutMs: this.#timeoutMs }, cause: timedOut }
        );
        end(timedOut);
      }, this.#timeoutMs);
      closed = () =>
        end(
          new ServerOperationFailure(
            "ISOLATION_GATE_CLOSED",
            "isolation gate closed"
          )
        );
      this.#lifetime.signal.addEventListener("abort", closed, { once: true });
    });
    try {
      return await Promise.race([
        this.#lateWork.run("isolation check", () =>
          this.#examine(docker, controller.signal)
        ),
        ended,
      ]);
    } finally {
      clearTimeout(timer);
      if (closed) this.#lifetime.signal.removeEventListener("abort", closed);
    }
  }

  async #examine(
    docker: DockerEnvironment,
    signal: AbortSignal
  ): Promise<Safety> {
    try {
      await docker.checkDaemon(signal);
      signal.throwIfAborted();
      const addresses = Object.values(os.networkInterfaces())
        .flatMap((interfaces) => interfaces ?? [])
        .map((address) => address.address)
        .filter((address) => !address.startsWith("fe80:"));
      // 중계는 요청한 이름을 정규 형태(`normalizeHost`)로 바꿔 목록과 비교하므로 목록도 그 형태로 적는다.
      // 장치 주소를 받은 그대로 적으면 목록에 없는 목적지로 거부되어 주소 확인이 막는지 보지 못한다.
      const hosts = [
        ...new Set(
          ["127.0.0.1", ...addresses].map((address) => {
            const host = normalizeHost(address);
            if (host === null)
              throw new ServerOperationFailure(
                "ISOLATION_ADDRESS_NOT_HOST",
                "a network interface address is not a destination host"
              );
            return host;
          })
        ),
      ];
      const targets = hosts.flatMap((host) =>
        [...new Set(this.#protectedPorts())].map((port) => ({ host, port }))
      );
      const result = await docker.probe(
        { blocked: targets, forbidden: targets },
        signal
      );
      if (
        result.interfaces.length > 0 ||
        result.reached.length > 0 ||
        result.proxied.length > 0
      ) {
        // 컨테이너가 쓴 글은 로그에 싣지 않는다: 우리가 보낸 목적지만 적고 나머지는 센다.
        const asked = new Set(targets.map(authority));
        const found = [result.reached, result.proxied].map((list) =>
          list.map(authority)
        );
        const [reached, proxied] = found.map((list) =>
          list.filter((target) => asked.has(target))
        );
        diagnostic(
          "error",
          "isolation.environment-unsafe",
          "the container can reach what it must not",
          {
            fields: {
              interfaces: result.interfaces.length,
              reached,
              proxied,
              notAsked: found.flat().filter((target) => !asked.has(target))
                .length,
            },
          }
        );
        return { status: "unsafe" };
      }
      // 끝까지 확인하지 못한 검사가 있으면 결과를 모르는 것이므로 안전하다고 보지 않는다(fail closed).
      if (result.unverified.length > 0) {
        diagnostic(
          "error",
          "isolation.safety-check-incomplete",
          "the safety check could not complete",
          { fields: { unverified: result.unverified } }
        );
        return { status: "unavailable" };
      }
      if (!result.toolsReached) {
        diagnostic(
          "error",
          "isolation.tools-unreachable",
          "the container could not reach the tools relay"
        );
        return { status: "unavailable" };
      }
      return { status: "safe", toolsBaseUrl: containerToolsOrigin };
    } catch (error) {
      // 멈춘 까닭 그대로면 실패가 아니다: 시한은 이미 남겼고, 관문의 닫기는 남길 것이 없다.
      if (signal.aborted && error === signal.reason)
        return { status: "unavailable" };
      diagnostic(
        "error",
        "isolation.safety-check-failed",
        "the safety check failed",
        { cause: error }
      );
      return { status: "unavailable" };
    }
  }

  /** Windows는 격리 실행이 컨테이너를 띄우지 않으므로 Docker를 부르지 않는다. 지우지 못해도 서버는 뜬다. */
  async removeOrphans(): Promise<ContainersCleared> {
    const docker = this.#docker;
    if (!docker || this.#windows) return "unchecked";
    return orIfProbeFailed(
      async () => {
        await docker.removeOrphans();
        return "confirmed" as const;
      },
      "failed" as const,
      (error) =>
        diagnostic(
          "warn",
          "isolation.leftover-containers-kept",
          "leftover containers were not removed",
          { cause: error }
        )
    );
  }

  async close(): Promise<void> {
    this.#lifetime.abort();
  }
}

/** 중계의 정책 조회. 실패를 남기는 일까지 서버가 센 일 안에서 끝나, 서버를 닫은 뒤에는 아무것도 하지 않는다. */
export const relayResearch =
  (
    work: ServerWork,
    load: (
      organizationId: string
    ) => Promise<readonly Destination[] | undefined>
  ): RelayHooks["research"] =>
  ({ organizationId }) =>
    track(work, { kind: "isolation_relay", step: "policy lookup" }, () =>
      orIfProbeFailed(
        async () => (await load(organizationId)) ?? [],
        "unreadable" as const,
        (error) =>
          diagnostic(
            "warn",
            "isolation.destinations-unread",
            "the research destinations could not be read",
            { fields: { organizationId }, cause: error }
          )
      )
    );
