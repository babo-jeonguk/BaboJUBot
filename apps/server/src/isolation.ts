import { createHash } from "node:crypto";
import os from "node:os";
import {
  failureCode,
  normalizeHost,
  settled,
  type ProviderConnection,
  type ProviderReadinessCheck,
} from "@babojubot/contracts";
import {
  containerToolsOrigin,
  type DockerEnvironment,
} from "@babojubot/runtime";

/**
 * 서버가 자기 컨테이너에 붙이고 시작 정리에서 고르는 주인 표식(`babojubot.owner`). 절대 경로로 받은 제품 폴더의 SHA-256 앞
 * 16자다. 같은 Docker를 쓰는 다른 제품 폴더의 컨테이너는 이 값이 달라 건드리지 않는다.
 */
export function containerOwner(productHome: string): string {
  return createHash("sha256").update(productHome).digest("hex").slice(0, 16);
}

/** 격리 실행을 시작하지 않은 이유. 제품이 쓴 안내라 실행 시도의 실패 문장으로 그대로 보인다. */
export class IsolationError extends Error {}

/** 실행 시도·세션 정비가 돌 곳과 그때의 조직 도구 주소. */
export type Placement = { execution?: "container"; toolsBaseUrl: string };

/** 격리 실행에 필요한 연결의 면: 실제 프로그램 연결인지와 인증 중계. */
export type IsolationTarget = Pick<
  ProviderConnection,
  "isolatable" | "credentialRelay"
>;

/**
 * 인증 중계 때문에 격리 실행을 할 수 없는 이유(#148). 로그인 원본은 컨테이너에 넣지 않으므로, 중계가 없거나 기존 구독으로 검증되지 않았으면
 * 실행하지 않는다(다른 경로로 원본을 넘기지 않는다). 중계가 연결의 로그인을 읽지 못해 실패 상태면 복구 전까지 새 실행을 막는다.
 */
function relayRefusal(
  target: IsolationTarget
): "credential_relay_unverified" | "credential_relay_failed" | null {
  const relay = target.credentialRelay;
  if (!relay?.verified) return "credential_relay_unverified";
  if (relay.failed()) return "credential_relay_failed";
  return null;
}
const relayRefusalText = {
  credential_relay_unverified:
    "이 프로바이더 연결은 격리 실행에서 쓸 인증 중계가 아직 검증되지 않아 실행하지 않았습니다.",
  credential_relay_failed:
    "인증 중계가 연결의 로그인을 쓰지 못해 실행하지 않았습니다. 로그인을 고친 뒤 준비 상태를 다시 확인하세요.",
};

type Safety =
  | { status: "safe"; toolsBaseUrl: string }
  | { status: "unsafe" | "unavailable" };

/** 격리 안전 확인 하나를 기다리는 시한의 기본값(ms). `IsolationGate`에 `timeoutMs`를 주지 않으면 이 값이다. */
export const isolationCheckTimeoutMs = 60_000;

/**
 * 격리 실행의 관문(#102, #149). 실행 시도 컨테이너에는 네트워크가 없고 실행 시도 밖의 중계(runtime relay)만 바깥·조직 도구로 잇는다.
 * 확인은 같은 컴퓨터의 Linux Docker Engine·이 제품 판의 이미지인지 본 뒤, 실행 시도와 같은 권한·중계의 시험 컨테이너로
 * 네트워크 장치가 없고 이 컴퓨터의 주소(사용자 API·DB 포트)에 직접 닿지 않으며, 중계를 거쳐도 그 포트가 열리지 않고,
 * 중계를 거친 조직 도구에는 닿는지(양성 대조) 본다.
 * 확인은 한 번 하고 결과를 나눠 쓰며 준비 확인을 다시 할 때 새로 한다. 확인을 통과하지 않으면 실제 연결은
 * 준비안됨이고 실행 시도는 컨테이너에서도 이 컴퓨터에서도 시작하지 않는다. 닫으면 진행 중인 확인을 끝내고 그 뒤로는 확인하지 않는다(격리 환경 없음).
 * Windows는 Docker 격리를 지원하지 않으므로 격리를 켜면 실제 연결은 준비안됨(격리 환경 없음)이고 실행 시도는 이 컴퓨터에서도 시작하지 않는다.
 */
export class IsolationGate {
  readonly #docker: DockerEnvironment | undefined;
  readonly #protectedPorts: () => number[];
  readonly #readIsolated: () => Promise<boolean>;
  readonly #hostUrl: () => string;
  readonly #timeoutMs: number;
  /** 이 컴퓨터의 운영체제가 Windows인지. Windows는 Docker 격리를 지원하지 않는다. */
  readonly #windows: boolean;
  /** 관문의 수명. 닫으면 진행 중인 확인을 끝내고 새 확인을 하지 않는다. */
  readonly #lifetime = new AbortController();
  #current: Promise<Safety> | undefined;
  /** 결과가 정해진 안전 확인. 아직 없는 확인을 기다리는 실행 시도만 진행 문구를 남긴다. */
  readonly #settled = new WeakSet<Promise<Safety>>();

  constructor(options: {
    docker: DockerEnvironment | undefined;
    /** 컨테이너에서 막혀야 하는 이 컴퓨터의 포트(사용자 API·DB). 부를 때 읽는다(사용자 API 포트는 listen 뒤에 정해짐). */
    protectedPorts: () => number[];
    readIsolated: () => Promise<boolean>;
    /** 격리하지 않는 실행의 조직 도구 주소(사용자 API 주소). */
    hostUrl: () => string;
    /** 안전 확인 한 번의 시한. 넘으면 격리 환경 없음이다. 기본 60초. */
    timeoutMs?: number;
    /** 이 컴퓨터의 운영체제. Windows는 Docker 격리를 지원하지 않아 격리 환경 없음으로 둔다(docs/providers.md 격리 실행). 기본 process.platform. */
    platform?: NodeJS.Platform;
  }) {
    this.#docker = options.docker;
    this.#protectedPorts = options.protectedPorts;
    this.#readIsolated = options.readIsolated;
    this.#hostUrl = options.hostUrl;
    this.#timeoutMs = options.timeoutMs ?? isolationCheckTimeoutMs;
    this.#windows = (options.platform ?? process.platform) === "win32";
  }

  check(): Promise<Safety> {
    if (this.#current) return this.#current;
    // Docker를 부르지 않는 결과(Docker 없음·Windows·닫힘)는 바로 정해져 기다림이 없다.
    const immediate =
      !this.#docker || this.#windows || this.#lifetime.signal.aborted;
    // 확인을 시작하기 전에 진행 중인 확인으로 둔다. 시작하는 사이 다시 불려도 같은 확인을 받는다.
    const current = Promise.withResolvers<Safety>();
    this.#current = current.promise;
    if (immediate) this.#settled.add(current.promise);
    else
      void settled(
        current.promise.finally(() => this.#settled.add(current.promise))
      );
    current.resolve(this.#probe());
    return current.promise;
  }

  invalidate(): void {
    this.#current = undefined;
  }

  /** `waiting`은 아직 끝나지 않은 안전 확인을 기다리게 될 때 한 번 부른다(실행 활동의 진행 문구). */
  async place(
    target: IsolationTarget | undefined,
    waiting?: () => void
  ): Promise<Placement> {
    if (target?.isolatable !== true || !(await this.#readIsolated()))
      return { toolsBaseUrl: this.#hostUrl() };
    const refusal = relayRefusal(target);
    if (refusal) throw new IsolationError(relayRefusalText[refusal]);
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
      "격리 실행 환경이 안전한지 확인하지 못해 실행하지 않았습니다."
    );
  }

  /** 준비 확인에서 먼저 보는 결과. 중계가 실패 상태면 로그인을 다시 읽어 보고, 실패할 때와 다른 로그인이 읽히면 풀어 준다(사용자가 로그인을 고친 뒤의 확인이 복구 경로다). */
  async readiness(
    target: IsolationTarget | undefined
  ): Promise<ProviderReadinessCheck | null> {
    if (target?.isolatable !== true || !(await this.#readIsolated()))
      return null;
    if (target.credentialRelay?.failed())
      await target.credentialRelay.recover();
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
        console.error("[isolation] safety check did not finish in time");
        end(new Error("isolation safety check timed out"));
      }, this.#timeoutMs);
      closed = () => end(new Error("isolation gate closed"));
      this.#lifetime.signal.addEventListener("abort", closed, { once: true });
    });
    try {
      return await Promise.race([
        this.#examine(docker, controller.signal),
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
      // 중계는 요청한 이름을 정규 형태(`normalizeHost`)로 바꿔 목록과 비교하므로 목록도 그 형태로 적는다. 장치 주소는 줄인 형태("::1")로 오므로
      // 그대로 적으면 목록에 없는 목적지(destination_not_allowed)로 거부되어, 주소 확인이 막는지 확인하지 못한 것으로 끝났다.
      const hosts = [
        ...new Set(
          ["127.0.0.1", ...addresses].map((address) => {
            const host = normalizeHost(address);
            if (host === null)
              throw new Error(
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
      )
        return { status: "unsafe" };
      // 끝까지 확인하지 못한 검사가 있으면 결과를 모르는 것이므로 안전하다고 보지 않는다(fail closed).
      if (result.unverified.length > 0) {
        console.error(
          `[isolation] safety check could not complete: ${result.unverified.join(", ")}`
        );
        return { status: "unavailable" };
      }
      if (!result.toolsReached) return { status: "unavailable" };
      return { status: "safe", toolsBaseUrl: containerToolsOrigin };
    } catch (error) {
      console.error(`[isolation] safety check failed (${failureCode(error)})`);
      return { status: "unavailable" };
    }
  }

  /** 지난 실행이 남긴 이 제품 폴더의 컨테이너를 지운다. Windows는 격리 실행이 컨테이너를 띄우지 않으므로(안전 확인과 같은 규칙) Docker를 부르지 않고, Docker 환경이 없어도 하지 않는다. 지우지 못하면 던진다. */
  async removeOrphans(): Promise<void> {
    if (this.#windows) return;
    await this.#docker?.removeOrphans();
  }

  /** 관문을 닫는다. 진행 중인 확인은 격리 환경 없음으로 끝나고 그 뒤로는 확인하지 않는다. */
  async close(): Promise<void> {
    this.#lifetime.abort();
  }
}
