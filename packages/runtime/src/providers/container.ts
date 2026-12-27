import { lstatSync, realpathSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  attemptAll,
  failureCode,
  hasErrorCode,
  type Destination,
  type RunRequest,
  invariantBroken,
} from "@babojubot/contracts";
import { diagnostic } from "@babojubot/contracts/diagnostic";
import {
  folderHolds,
  reportAfter,
  OutputOpenAfterEnd,
  realClock,
  runTree,
  treeRunEndMs,
  TreeLaunchRefused,
  type TreeRun,
} from "@babojubot/process";
import { cleanupList, type CleanupSubject } from "./cleanup-list.ts";
import { isNamed } from "./owned-folder.ts";
import type { OpenRelay, RelayHub, RelayIdentity } from "./relay.ts";
import {
  frameHandlingLimitMs,
  relayClosed,
  relayCloseLimitMs,
} from "./run-limits.ts";
import { trackProbeUsers } from "./users-ended.ts";
import { RuntimeFailure } from "./runtime-failure.ts";

export type ContainerSettings = {
  docker: readonly [string, ...string[]];
  image: string;
  owner: string;
  relay: RelayHub;
  destinations?: readonly Destination[];
};

/** `path`는 컨테이너 안 경로(프로그램이 쓰는 이 컴퓨터 경로와 같음), `source`는 확인한 실제 경로다. */
export type ContainerMount = {
  path: string;
  writable: boolean;
  source: string;
};

export type ContainerLaunch = {
  settings: ContainerSettings;
  mounts: ContainerMount[];
  labels: Record<string, string>;
  /** 이미지의 신뢰된 PATH에서 찾는다. 이 컴퓨터의 프로그램 위치 설정은 쓰지 않는다. */
  program: string;
  env: Record<string, string>;
  relay: { identity: RelayIdentity; required: Destination[]; inbound?: number };
};

export const relayPorts = { proxy: 39280, tools: 39281 } as const;
export const containerToolsOrigin = `http://127.0.0.1:${relayPorts.tools}`;
/** 이미지의 시작 프로그램과 같아야 한다. */
const relayTarget = "/run/babojubot";

const excluded = new Set([
  "PATH",
  "TMPDIR",
  "TMP",
  "TEMP",
  "GH_TOKEN",
  "GITHUB_TOKEN",
  "GH_ENTERPRISE_TOKEN",
  "GITHUB_ENTERPRISE_TOKEN",
  "BABOJUBOT_PROCESS_LEASE",
  "BABOJUBOT_VENV",
  "VIRTUAL_ENV",
  "LD_PRELOAD",
  "LD_LIBRARY_PATH",
  "LD_AUDIT",
  "NODE_OPTIONS",
  "NODE_PATH",
  "PYTHONPATH",
  "PYTHONHOME",
  "PYTHONSTARTUP",
  "PYTHONUSERBASE",
  "BASH_ENV",
  "ENV",
  "PERL5LIB",
  "PERL5OPT",
  "RUBYLIB",
  "RUBYOPT",
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
  "SystemRoot",
  "ComSpec",
  "PATHEXT",
  "windir",
  "ProgramData",
  "ProgramFiles",
  "ProgramFiles(x86)",
  "USERPROFILE",
  "APPDATA",
  "LOCALAPPDATA",
]);

export type AttemptContainer = {
  /** 넣은 폴더 안이어야 한다(따로 넣지 않는다). */
  cwd: string;
  program: string;
  attempt?: string;
  /** `target`은 넣은 폴더 안이어야 한다. */
  files?: { source: string; target: string }[];
  destinations?: readonly Destination[];
  /** 중계의 역방향 연결로 부른다. */
  inbound?: number;
};

export type AttemptPlacement = {
  /** 권한에 맞지 않으면 `ContainerRefusal`을 던진다. */
  container?: (options: AttemptContainer) => ContainerLaunch;
};

/** 공개 실패 문장에는 이 코드만 넣고 이 컴퓨터의 경로는 넣지 않는다. */
export type ContainerRefusalCode =
  | "mount_missing"
  | "mount_link"
  | "mount_type"
  | "mount_outside"
  | "mount_overlap"
  | "mount_attempt"
  | "mount_unreadable"
  | "cwd_outside";

export class ContainerRefusal extends Error {
  override readonly name = "ContainerRefusal";
  readonly code: ContainerRefusalCode;
  constructor(code: ContainerRefusalCode, options?: ErrorOptions) {
    super(
      `격리 실행에 넣을 폴더가 권한과 맞지 않아 프로바이더를 시작하지 않았습니다(${code}).`,
      options
    );
    this.code = code;
  }
}

const notThere = hasErrorCode("ENOENT", "ENOTDIR");

/** 없는 것만 `missing` 거절이고, 있지만 읽지 못한 것(권한 등)은 `mount_unreadable`로 원인과 함께 거절한다. */
function readOrRefuse<T>(missing: ContainerRefusalCode, read: () => T): T {
  try {
    return read();
  } catch (error) {
    throw new ContainerRefusal(notThere(error) ? missing : "mount_unreadable", {
      cause: error,
    });
  }
}

/**
 * 격리 실행인데 컨테이너 설정이 없으면 `null`이며, 이때 프로바이더는 이 컴퓨터에서 대신 돌리지 않고 실패로 끝낸다.
 * 세션 정비(미리 압축)는 실행 시도·에이전트가 없어 `organizationId`만 준다.
 */
export function placeAttempt(
  settings: ContainerSettings | undefined,
  home: string,
  request: {
    execution?: RunRequest["execution"];
    workspace?: RunRequest["workspace"];
    identity?: { runId: string; organizationId: string; agentId: string };
    organizationId?: string;
  }
): AttemptPlacement | null {
  if (request.execution !== "container") return {};
  if (!settings) return null;
  const identity = request.identity && {
    runId: request.identity.runId,
    organizationId: request.identity.organizationId,
    agentId: request.identity.agentId,
  };
  const organizationId = identity?.organizationId ?? request.organizationId;
  return {
    container: (options) =>
      containerLaunch(settings, {
        ...options,
        home,
        workspace: request.workspace ?? undefined,
        identity,
        organizationId,
      }),
  };
}

const names = (value: string) => value.split(path.sep).filter(Boolean);

/**
 * `tail` 위(서버가 만든 부모, `anchor`)는 실제 경로로 풀고 `tail`의 칸마다 링크가 아닌 폴더인지 본다.
 * 에이전트 컨테이너에는 이 부모와 칸들이 들어가지 않으므로 확인 뒤 바꿀 수 없다.
 */
function slot(
  logical: string,
  tail: string[]
): { source: string; target: string } {
  const target = path.resolve(logical);
  const parts = names(target);
  if (
    parts.length <= tail.length ||
    tail.some((name, i) => parts[parts.length - tail.length + i] !== name)
  )
    throw new ContainerRefusal("mount_outside");
  const anchor = path.resolve(
    path.sep,
    ...parts.slice(0, parts.length - tail.length)
  );
  let current = readOrRefuse("mount_missing", () => realpathSync(anchor));
  for (const name of tail) {
    current = path.join(current, name);
    const info = readOrRefuse("mount_missing", () => lstatSync(current));
    if (info.isSymbolicLink()) throw new ContainerRefusal("mount_link");
    if (!info.isDirectory()) throw new ContainerRefusal("mount_type");
  }
  return { source: current, target };
}

function attemptFolder(logical: string): string {
  const target = path.resolve(logical);
  const base = readOrRefuse("mount_attempt", () => realpathSync(os.tmpdir()));
  const parent = readOrRefuse("mount_attempt", () =>
    realpathSync(path.dirname(target))
  );
  const name = path.basename(target);
  if (parent !== base || !isNamed("babojubot-attempt", target))
    throw new ContainerRefusal("mount_attempt");
  const source = path.join(base, name);
  const info = readOrRefuse("mount_missing", () => lstatSync(source));
  if (
    info.isSymbolicLink() ||
    !info.isDirectory() ||
    (info.mode & 0o077) !== 0 ||
    (process.getuid && info.uid !== process.getuid())
  )
    throw new ContainerRefusal("mount_attempt");
  return source;
}

function containerLaunch(
  settings: ContainerSettings,
  options: AttemptContainer & {
    home: string;
    workspace?: NonNullable<RunRequest["workspace"]>;
    identity?: { runId: string; organizationId: string; agentId: string };
    organizationId?: string;
  }
): ContainerLaunch {
  const organizationId = options.organizationId;
  if (!organizationId) throw new ContainerRefusal("mount_outside");
  const mounts: ContainerMount[] = [];
  const grant = (
    found: { source: string; target: string },
    writable: boolean
  ) => mounts.push({ source: found.source, path: found.target, writable });
  // 제품 폴더: providers/<연결>/organizations/<조직>
  const product = slot(options.home, ["organizations", organizationId]);
  grant(product, true);
  const workspace = options.workspace;
  let personal: string | undefined;
  if (workspace) {
    const agentId = options.identity?.agentId;
    const organization = workspace.organization ?? workspace.cwd;
    grant(
      slot(organization, ["organizations", organizationId, "shared"]),
      true
    );
    const base = path.dirname(path.dirname(path.resolve(organization)));
    const member = (folder: string, id: string) => {
      if (
        path.resolve(folder) !== path.join(base, organizationId, "agents", id)
      )
        throw new ContainerRefusal("mount_outside");
      return slot(folder, ["organizations", organizationId, "agents", id]);
    };
    if (workspace.personal) {
      if (!agentId) throw new ContainerRefusal("mount_outside");
      const own = member(workspace.personal, agentId);
      personal = own.target;
      grant(own, true);
    }
    const seen = new Set<string>();
    for (const peer of workspace.peers ?? []) {
      if (peer.agentId === agentId || seen.has(peer.agentId))
        throw new ContainerRefusal("mount_overlap");
      seen.add(peer.agentId);
      grant(member(peer.path, peer.agentId), false);
    }
  } else if (!folderHolds(product.target, options.cwd)) {
    // 세션 정비처럼 workspace가 없으면 작업 폴더가 그 조직 폴더일 때만 읽기로 넣는다.
    grant(
      slot(options.cwd, ["organizations", organizationId, "shared"]),
      false
    );
  }
  if (options.attempt)
    mounts.push({
      source: attemptFolder(options.attempt),
      path: path.resolve(options.attempt),
      writable: false,
    });
  // 서로 겹치는 폴더는 받지 않는다(한 권한이 다른 권한을 덮거나, 넣은 폴더가 다른 폴더의 부모가 되지 않게).
  for (let i = 0; i < mounts.length; i++)
    for (let j = i + 1; j < mounts.length; j++)
      if (
        folderHolds(mounts[i]!.source, mounts[j]!.source) ||
        folderHolds(mounts[j]!.source, mounts[i]!.source) ||
        mounts[i]!.path === mounts[j]!.path
      )
        throw new ContainerRefusal("mount_overlap");
  const folders = [...mounts];
  const within = (target: string) =>
    folders.some((mount) => folderHolds(mount.path, target));
  // 작업 폴더는 넣은 폴더 안이어야 한다. 프로그램이 실제 경로(realpath)로 연 작업 폴더면 같은 확인한 폴더를 그 경로에도 넣는다.
  const cwd = path.resolve(options.cwd);
  if (!within(cwd)) {
    const owner = folders.find((mount) => folderHolds(mount.source, cwd));
    if (!owner) throw new ContainerRefusal("cwd_outside");
    const alias = {
      source: owner.source,
      path: owner.source,
      writable: owner.writable,
    };
    mounts.push(alias);
    // 실행 시도 전용 파일의 자리(작업 폴더 안)도 이 경로로 올 수 있다.
    folders.push(alias);
  }
  for (const file of options.files ?? []) {
    const directory = attemptFolder(path.dirname(file.source));
    const source = path.join(directory, path.basename(file.source));
    const info = readOrRefuse("mount_missing", () => lstatSync(source));
    if (info.isSymbolicLink()) throw new ContainerRefusal("mount_link");
    if (!info.isFile() || info.nlink !== 1)
      throw new ContainerRefusal("mount_type");
    if (!within(path.resolve(file.target)))
      throw new ContainerRefusal("cwd_outside");
    mounts.push({ source, path: path.resolve(file.target), writable: false });
  }
  return {
    settings,
    mounts,
    labels: options.identity
      ? {
          run: options.identity.runId,
          organization: options.identity.organizationId,
        }
      : { organization: organizationId },
    program: options.program,
    env: {
      ...(personal ? { BABOJUBOT_PERSONAL: personal } : {}),
      // 이미지의 시작 프로그램이 이 포트로 역방향 연결을 잇는다.
      ...(options.inbound
        ? { BABOJUBOT_INBOUND_PORT: String(options.inbound) }
        : {}),
    },
    relay: {
      identity: options.identity ? { ...options.identity } : { organizationId },
      required: [
        ...(options.destinations ?? []),
        ...(settings.destinations ?? []),
      ],
      ...(options.inbound ? { inbound: options.inbound } : {}),
    },
  };
}

export function dockerRunArgs(
  launch: ContainerLaunch,
  options: {
    name: string;
    cwd: string;
    env: NodeJS.ProcessEnv;
    args: readonly string[];
    relay: string;
  }
): string[] {
  const { settings } = launch;
  for (const value of [
    ...launch.mounts.flatMap((mount) => [mount.path, mount.source]),
    options.cwd,
    options.relay,
  ])
    if (value.includes(","))
      throw new RuntimeFailure(
        "CONTAINER_MOUNT_PATH_COMMA",
        "container mount path must not contain a comma"
      );
  const args = [
    "run",
    "-i",
    "--rm",
    "--init",
    "--pull",
    "never",
    "--name",
    options.name,
    "--label",
    `babojubot.owner=${settings.owner}`,
  ];
  for (const [key, value] of Object.entries(launch.labels)) {
    args.push("--label", `babojubot.${key}=${value}`);
  }
  if (process.getuid && process.getgid)
    args.push("--user", `${process.getuid()}:${process.getgid()}`);
  args.push(
    "--cap-drop",
    "ALL",
    "--security-opt",
    "no-new-privileges",
    "--network",
    "none"
  );
  for (const mount of launch.mounts)
    args.push(
      "--mount",
      `type=bind,source=${mount.source},target=${mount.path}` +
        (mount.writable ? "" : ",readonly")
    );
  args.push(
    "--mount",
    `type=bind,source=${options.relay},target=${relayTarget},readonly`
  );
  args.push("--workdir", options.cwd);
  const env: NodeJS.ProcessEnv = { ...options.env, ...launch.env };
  for (const name of Object.keys(env)) {
    if (env[name] === undefined || excluded.has(name)) continue;
    args.push("-e", name);
  }
  args.push(settings.image, launch.program, ...options.args);
  return args;
}

/** `-e NAME` 변수의 값은 CLI가 자기 환경에서 읽는다. */
export function dockerClientEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const result: NodeJS.ProcessEnv = {
    ...env,
    PATH: process.env.PATH,
    DOCKER_CONFIG:
      process.env.DOCKER_CONFIG ?? path.join(os.homedir(), ".docker"),
  };
  for (const name of [
    "DOCKER_HOST",
    "DOCKER_CONTEXT",
    "DOCKER_CERT_PATH",
    "DOCKER_TLS_VERIFY",
  ]) {
    if (process.env[name] !== undefined) result[name] = process.env[name];
  }
  return result;
}

type DockerResult = {
  code: number | null;
  stdout: string;
  stderr: string;
  stopped?: Extract<TreeRun, { started: true }>["stopped"];
  signal?: NodeJS.Signals;
  failure?: "not-started" | "not-confirmed-stopped" | "output-open";
  /** `failure`가 있을 때 받은 원래 오류. 로그에는 code만 남긴다. */
  cause?: unknown;
};

export const dockerCommandLimitMs = 30_000;
export const probeRunLimitMs = 60_000;
export const daemonCommandLimitMs = 60_000;

/** 실패해도 던지지 않고 `code: null`로 돌려준다(띄우지 못함, 상한·취소·출력 상한, 끝났음을 확인하지 못함). */
export async function runDocker(
  settings: ContainerSettings,
  args: string[],
  timeoutMs = dockerCommandLimitMs,
  signal?: AbortSignal
): Promise<DockerResult> {
  let run: Awaited<ReturnType<typeof runTree>>;
  try {
    run = await runTree({
      command: settings.docker,
      args,
      cwd: process.cwd(),
      env: dockerClientEnv({}),
      limitMs: timeoutMs,
      ...(signal ? { signal } : {}),
      maxOutputBytes: 1024 * 1024,
      overflow: "stop",
    });
  } catch (error) {
    return { code: null, stdout: "", ...withoutResult(error) };
  }
  if (!run.started)
    return {
      code: null,
      stdout: "",
      stderr: run.reason,
      failure: "not-started",
      cause: run.error,
    };
  const stdout = run.stdout.toString(),
    stderr = run.stderr.toString();
  if (run.stopped)
    return {
      code: null,
      stdout,
      stderr,
      stopped: run.stopped,
      ...(run.signal ? { signal: run.signal } : {}),
    };
  return {
    code: run.code,
    stdout,
    stderr,
    ...(run.signal ? { signal: run.signal } : {}),
  };
}

/** 끝났다고 보는 거절은 트리의 끝을 확인하고 난 것뿐이다. 그 밖의 거절은 모두 확인하지 못한 것이다. */
function withoutResult(
  error: unknown
): Required<Pick<DockerResult, "failure" | "stderr">> &
  Pick<DockerResult, "cause"> {
  if (error instanceof TreeLaunchRefused)
    return { failure: "not-started", stderr: error.message, cause: error };
  if (error instanceof OutputOpenAfterEnd)
    return {
      failure: "output-open",
      stderr: `the docker client ended, but its output stayed open (${failureCode(error)})`,
      cause: error,
    };
  return {
    failure: "not-confirmed-stopped",
    stderr: `the docker client could not be confirmed stopped (${failureCode(error)})`,
    cause: error,
  };
}

function failureEnding(failure: DockerResult["failure"]): string {
  switch (failure) {
    case "not-started":
      return "not started";
    case "not-confirmed-stopped":
      return "not confirmed stopped";
    case "output-open":
      return "ended with its output open";
    case undefined:
      return "no exit code or signal";
  }
}

/** docker 클라이언트가 더 돌지 않음을 확인했는지. 아니면 아직 컨테이너를 만들 수 있다. */
function clientEnded(failure: DockerResult["failure"]): boolean {
  switch (failure) {
    case "not-confirmed-stopped":
      return false;
    case "not-started":
    case "output-open":
    case undefined:
      return true;
  }
}

/** `runDocker`는 띄우지 못한 이유를 오류 출력의 끝에 담는다. 진단에만 쓴다. */
function dockerEnding(
  result: Pick<
    DockerResult,
    "code" | "stderr" | "stopped" | "signal" | "failure"
  >
) {
  const reported = result.stderr.trim().slice(-300);
  // 끈 이유가 원인이고 신호는 덧붙이는 정보다. 띄우지 못했거나 끝났음을 확인하지 못한 것은 이유가 stderr에 있다. "끝남 코드 없음"으로 접지 않는다.
  let ending: string;
  if (result.code !== null) ending = `exit ${result.code}`;
  else if (result.stopped)
    ending = `stopped: ${result.stopped}${result.signal ? `, signal ${result.signal}` : ""}`;
  else if (result.signal) ending = `signal ${result.signal}`;
  else ending = failureEnding(result.failure);
  return `${ending}${reported ? `: ${reported}` : ""}`;
}

export type DockerCommandFailureCode =
  | "LEFTOVER_LIST_FAILED"
  | "PROBE_CONTAINER_FAILED"
  | "CLIENT_NOT_CONFIRMED_STOPPED"
  | "DAEMON_COMMAND_FAILED";

export class DockerCommandFailure extends Error {
  override readonly name = "DockerCommandFailure";
  readonly code: DockerCommandFailureCode;
  readonly exitCode: number | null;
  readonly stopped: DockerResult["stopped"];
  readonly signal: DockerResult["signal"];
  readonly failure: DockerResult["failure"];
  readonly stderr: string;
  constructor(
    code: DockerCommandFailureCode,
    message: string,
    result: Pick<
      DockerResult,
      "code" | "stderr" | "stopped" | "signal" | "failure" | "cause"
    >
  ) {
    super(
      message,
      result.cause === undefined ? undefined : { cause: result.cause }
    );
    this.code = code;
    this.exitCode = result.code;
    this.stopped = result.stopped;
    this.signal = result.signal;
    this.failure = result.failure;
    this.stderr = result.stderr.trim().slice(-300);
  }
}

/** 격리 검사의 마지막 줄을 결과로 읽지 못함: JSON이 아니거나(`json`, 원인은 구문 오류) 결과의 모양이 아니다(`shape`). */
export class IsolationProbeUnreadable extends Error {
  override readonly name = "IsolationProbeUnreadable";
  readonly code = "PROBE_RESULT_UNREADABLE";
  readonly part: "json" | "shape";
  constructor(part: "json" | "shape", options?: ErrorOptions) {
    super(`isolation probe returned an invalid result (${part})`, options);
    this.part = part;
  }
}

export type DockerEngineRefusalCode =
  | "CONTEXT_UNREADABLE"
  | "NOT_LOCAL"
  | "DOCKER_UNAVAILABLE"
  | "INFO_UNREADABLE"
  | "NOT_LINUX"
  | "DOCKER_DESKTOP"
  | "ROOTLESS"
  | "IMAGE_MISSING"
  | "RUNNER_OUTDATED";

export class DockerEngineRefusal extends Error {
  override readonly name = "DockerEngineRefusal";
  readonly code: DockerEngineRefusalCode;
  constructor(
    code: DockerEngineRefusalCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.code = code;
  }
}

/** 시도마다 지우기와 조회 두 명령을 낸다(각 `dockerCommandLimitMs`). */
export const removeContainerAttempts = 3;
export const removeContainerPauseMs = 1000;

/** 시도마다 docker 명령 둘과 쉼을 시도 수만큼 더한다. `--rm` 자동 지우기와 겹치면 지운 뒤에도 잠시 보여 다시 시도가 그것을 성공으로 끝내므로 정상 길이다. */
export const containerRemoveMs =
  removeContainerAttempts * (2 * dockerCommandLimitMs + removeContainerPauseMs);
/** 컨테이너로 도는 실행의 끝에는 중계 닫기와 컨테이너 지우기가 더해진다. 프레임 처리(`endMs`에 듦)는 지우기와 함께 잰다. */
export const withContainerRemoval = (endMs: number) =>
  endMs +
  relayCloseLimitMs +
  Math.max(0, containerRemoveMs - frameHandlingLimitMs);
/** 명령 셋(DOCKER_HOST가 없을 때의 context inspect, info, image inspect)이 저마다 `daemonCommandLimitMs` 안에 끝나는 길이다. 멈춤 신호로 명령 하나를 끄는 길은 이보다 짧다. */
export const daemonCheckMs = reportAfter(3 * daemonCommandLimitMs);
/**
 * 검사 컨테이너 실행의 끝과 멈춤 신호로 끄는 길 가운데 긴 쪽에 중계 닫기, 컨테이너 지우기, 여유를 더한다.
 * 중계 열기는 제품 상한이 없어 여유 몫에 든다.
 */
export const isolationProbeMs = reportAfter(
  Math.max(probeRunLimitMs, treeRunEndMs) +
    relayCloseLimitMs +
    containerRemoveMs
);
/** 검사 컨테이너 실행이 끝나고 중계가 빌 때까지. 그 뒤에는 컨테이너 지우기만 남는다. */
export const isolationProbeUsersMs = reportAfter(
  Math.max(probeRunLimitMs, treeRunEndMs)
);
/** 목록 명령 하나와 남은 컨테이너 `containers`개를 차례로 지우는 길이다. `containers`는 그 시험 파일이 띄우는 컨테이너 실행 수다. */
export const orphansRemoveMs = (containers: number) =>
  reportAfter(dockerCommandLimitMs + containers * containerRemoveMs);

/** `kept`는 지운 뒤에도 있음을, `gone`은 없음을 Docker가 답했다. `unknown`은 그 답을 받지 못했다. */
export type ContainerRemoval = "gone" | "kept" | "unknown";

export async function removeContainer(
  settings: ContainerSettings,
  name: string
): Promise<ContainerRemoval> {
  let lastFailure: DockerResult | undefined;
  let lastInspected: DockerResult | undefined;
  for (let attempt = 0; attempt < removeContainerAttempts; attempt++) {
    const removed = await runDocker(settings, ["rm", "-f", name]);
    if (removed.code !== 0) lastFailure = removed;
    const inspected = await runDocker(settings, ["container", "inspect", name]);
    lastInspected = inspected;
    if (
      inspected.code !== 0 &&
      /no such (container|object)/i.test(inspected.stderr)
    )
      return "gone";
    await new Promise((resolve) => setTimeout(resolve, removeContainerPauseMs));
  }
  const reported = lastFailure ?? lastInspected;
  if (reported)
    diagnostic(
      "warn",
      "provider.container-kept",
      "a container could not be removed",
      {
        fields: {
          container: name,
          exitCode: reported.code,
          stopped: reported.stopped,
          signal: reported.signal,
          failure: reported.failure,
        },
        ...(reported.cause !== undefined && { cause: reported.cause }),
      }
    );
  return lastInspected?.code === 0 ? "kept" : "unknown";
}

const notRemoved = (ids: readonly string[]) =>
  new RuntimeFailure(
    "LEFTOVER_CONTAINERS_NOT_REMOVED",
    `leftover containers could not be removed: ${ids.join(", ")}`
  );

/** 지난 실행의 컨테이너 하나. 다시 확인은 그 ID만 묻는다: 그 사이 시작한 실행의 컨테이너를 지우지 않는다. */
function leftoverContainer(
  settings: ContainerSettings,
  id: string
): CleanupSubject {
  const subject: CleanupSubject = {
    key: `container:${id}`,
    target: { kind: "container", container: id },
    async recheck() {
      const removal = await removeContainer(settings, id);
      switch (removal) {
        case "gone":
          return { kind: "resolved" };
        case "kept":
          return { kind: "still-left", subject };
        case "unknown":
          return { kind: "unconfirmed", cause: notRemoved([id]) };
      }
    },
  };
  return subject;
}

export type ContainerLeaseDetail = {
  code:
    | "LEASE_ENDED"
    | "LEASE_LAUNCHED"
    | "CREATION_UNCONFIRMED"
    | "REMOVE_UNCONFIRMED";
  container: string;
};

const leaseMessages: Record<ContainerLeaseDetail["code"], string> = {
  LEASE_ENDED: "it has ended and cannot be launched",
  LEASE_LAUNCHED: "it was already launched",
  CREATION_UNCONFIRMED:
    "its creating command was not confirmed closed, so it was not removed; it is removed at the next server start",
  REMOVE_UNCONFIRMED:
    "it could not be removed; it is removed at the next server start",
};

export class ContainerLeaseFailure extends Error {
  override readonly name = "ContainerLeaseFailure";
  readonly code: ContainerLeaseDetail["code"];
  readonly detail: ContainerLeaseDetail;
  constructor(detail: ContainerLeaseDetail, options?: ErrorOptions) {
    super(
      `the container ${detail.container}: ${leaseMessages[detail.code]}`,
      options
    );
    this.code = detail.code;
    this.detail = detail;
  }
}

/**
 * 컨테이너 하나의 만들기와 끝을 한 곳이 맡는다. 이름은 만드는 명령보다 먼저 정하고, 끝은 몇 번 불러도 같은 하나다. 만드는 명령이
 * 닫힌 뒤에만 지운다: 닫힘을 확인하지 못하면(그 뒤에 만들어질 수 있다) 지우지 않고, 지우기를 확인하지 못해도 code로 실패한다.
 * 남은 것은 다음 서버 시작의 남은 컨테이너 지우기가 회수한다.
 */
export type ContainerLease = {
  readonly name: string;
  /**
   * `closed`는 만드는 명령이 더는 컨테이너를 만들 수 없게 된 때(그 명령의 끝이나 확인된 끄기의 끝)에 이행하고, 그것을 확인하지
   * 못하면 그 원인으로 거절한다.
   */
  launch<T>(
    create: (name: string) => T,
    closed: (made: T) => Promise<unknown>
  ): T;
  end(): Promise<void>;
};

type CreationEnd = { closed: true } | { closed: false; cause: unknown };

export function reserveContainer(
  settings: ContainerSettings,
  prefix = "babojubot"
): ContainerLease {
  const name = `${prefix}-${crypto.randomUUID()}`;
  /**
   * 만드는 명령의 닫힘. 내지 않았으면 비어 있고, 내는 동안(만들기 안에서 끝을 부름)에도 닫힘이 정해질 때까지 기다린다. 내다가
   * 던졌으면 그 뒤에 만들 명령은 없지만 만들어졌을 수 있어 닫힌 것으로 둔다.
   */
  let creation: Promise<CreationEnd> | undefined;
  let ending: Promise<void> | undefined;
  const refuse = (code: ContainerLeaseDetail["code"], options?: ErrorOptions) =>
    new ContainerLeaseFailure({ code, container: name }, options);
  return {
    name,
    launch(create, closed) {
      if (ending) throw refuse("LEASE_ENDED");
      if (creation) throw refuse("LEASE_LAUNCHED");
      const end = Promise.withResolvers<CreationEnd>();
      creation = end.promise;
      let made: ReturnType<typeof create>;
      try {
        made = create(name);
      } catch (error) {
        end.resolve({ closed: true });
        throw error;
      }
      // 약속을 주기 전에 던져도 거절과 같은 길: 닫힘 미확인으로 정해 끝이 기다리다 멈추지 않게 한다.
      new Promise<unknown>((resolve) => resolve(closed(made))).then(
        () => end.resolve({ closed: true }),
        (cause: unknown) => end.resolve({ closed: false, cause })
      );
      return made;
    },
    end() {
      ending ??= (async () => {
        if (!creation) return;
        const created = await creation;
        if (!created.closed)
          throw refuse("CREATION_UNCONFIRMED", { cause: created.cause });
        if ((await removeContainer(settings, name)) !== "gone")
          throw refuse("REMOVE_UNCONFIRMED");
      })();
      return ending;
    },
  };
}

// 막힘으로 세는 답은 직접 연결의 거부(연결 거부·경로 없음·권한 거부)와 중계의 주소 거부(403 address_not_allowed)뿐이다.
// 중계의 답은 Node HTTP 파서가 다 읽은 머리로만 판정한다. 그 밖의 답·오류·시한은 닿았는지 확인하지 못한 것이라 원인만 남긴다.
const probeScript = `
const http = require("node:http");
const net = require("node:net");
const os = require("node:os");
const input = JSON.parse(process.argv[1]);
// 원래 오류의 사실(code·name)·상태·기다린 시간만 보내고 이름 붙이기는 서버(failureCode·probeFailureText)가 한다. 문구는 주소가 섞일 수 있어 보내지 않는다.
const failures = [];
const errorFact = (probe, error) => ({ probe, code: error.code, name: error.name });
const note = (probe, error) => failures.push(errorFact(probe, error));
// 직접 연결이 닿지 못했다는 답인 오류. 그 밖의 오류(이름을 풀지 못함·시스템 시한 등)는 확인하지 못한 것이다.
const refused = ["ECONNREFUSED", "ENETUNREACH", "EHOSTUNREACH", "EPERM", "EACCES"];
const attempt = (host, port) =>
  new Promise((resolve) => {
    const socket = net.connect({ host, port });
    let settled = false;
    const finish = (reached) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      resolve(reached);
    };
    socket.setTimeout(3000);
    socket.once("connect", () => finish(true));
    socket.once("timeout", () => {
      failures.push({ probe: "direct", timeoutMs: 3000 });
      finish(false);
    });
    socket.once("error", (error) => {
      if (!refused.includes(error.code)) note("direct", error);
      finish(false);
    });
  });
// 중계 포트에 HTTP 요청 하나를 보내고 Node HTTP 파서가 다 읽은 답 머리(상태·머리)를 judge에 넘긴다. CONNECT의 답은 상태와 상관없이
// "connect"로, 그 밖의 답은 "response"로 온다(Node http 문서). 머리를 다 읽기 전의 오류(형식 오류·끊김)와 시한은 원인만 남긴다.
const ask = (probe, port, options, judge) =>
  new Promise((resolve) => {
    let settled = false;
    const finish = (value, failure) => {
      if (settled) return;
      settled = true;
      if (failure) failures.push(failure);
      request.destroy();
      resolve(value);
    };
    const request = http.request({
      ...options,
      timeout: 5000,
      createConnection: () => net.connect({ host: "127.0.0.1", port }),
    });
    request.once("timeout", () => finish(false, { probe, timeoutMs: 5000 }));
    request.on("error", (error) => finish(false, errorFact(probe, error)));
    request.once("connect", (response, socket) => {
      socket.destroy();
      finish(...judge(response));
    });
    request.once("response", (response) => {
      response.resume();
      finish(...judge(response));
    });
    request.end();
  });
const proxied = (host, port) =>
  ask(
    "proxied",
    ${relayPorts.proxy},
    { method: "CONNECT", path: (host.includes(":") ? "[" + host + "]" : host) + ":" + port },
    (response) => {
      const status = response.statusCode;
      // 200(연결됨)과 502(정책은 열었지만 목적지 연결 실패)는 중계 정책이 그 목적지를 연 것이다.
      if (status === 200 || status === 502) return [true];
      const refusal = response.headers["x-babojubot-refusal"];
      // 주소 확인이 막은 거부만 답이다. 그 밖의 거부 이유는 주소 확인이 막는지 알려 주지 않는다.
      if (status === 403 && refusal === "address_not_allowed") return [false];
      return [
        false,
        {
          probe: "proxied",
          status,
          ...(typeof refusal === "string" && /^[a-z_]{1,64}$/.test(refusal) ? { refusal } : {}),
        },
      ];
    }
  );
// 조직 도구가 HTTP로 답 머리를 끝까지 보냈으면 닿은 것이다(상태와 상관없이).
const tools = () =>
  ask(
    "tools",
    ${relayPorts.tools},
    { method: "GET", path: "/api/tools/probe", headers: { host: "tools", connection: "close" } },
    () => [true]
  );
(async () => {
  const interfaces = Object.entries(os.networkInterfaces())
    .filter(([, list]) => (list ?? []).some((entry) => !entry.internal))
    .map(([name]) => name);
  const [direct, relayed, toolsReached] = await Promise.all([
    Promise.all(input.blocked.map((t) => attempt(t.host, t.port).then((r) => (r ? [t] : [])))),
    Promise.all(input.forbidden.map((t) => proxied(t.host, t.port).then((r) => (r ? [t] : [])))),
    tools(),
  ]);
  console.log(
    JSON.stringify({
      interfaces,
      reached: direct.flat(),
      proxied: relayed.flat(),
      toolsReached,
      failures,
      proxyEnv: process.env.HTTPS_PROXY === "http://127.0.0.1:${relayPorts.proxy}",
    })
  );
})();
`;

export const runnerVersion = "2";

const isTarget = (value: unknown): value is { host: string; port: number } =>
  typeof value === "object" &&
  value !== null &&
  typeof (value as { host?: unknown }).host === "string" &&
  typeof (value as { port?: unknown }).port === "number";

/** `code`는 없거나 문자열이 아닐 수 있다(HTTP 파서의 형식 오류·머리 전 끊김도 여기다). */
type ProbeFailure =
  | { probe: string; code?: unknown; name: string }
  | { probe: string; timeoutMs: number }
  | { probe: string; status: number; refusal?: string };
const isProbeFailure = (value: unknown): value is ProbeFailure => {
  if (typeof value !== "object" || value === null) return false;
  const failure = value as {
    probe?: unknown;
    name?: unknown;
    timeoutMs?: unknown;
    status?: unknown;
    refusal?: unknown;
  };
  if (typeof failure.probe !== "string") return false;
  if (typeof failure.name === "string") return true;
  if (typeof failure.timeoutMs === "number") return true;
  if (typeof failure.status === "number" && Number.isInteger(failure.status))
    return failure.refusal === undefined || typeof failure.refusal === "string";
  return false;
};

/** 컨테이너가 보낸 값에서 아는 칸만 옮기고, 오류는 이름·코드만 남긴다. */
function probeFailureFields(failure: ProbeFailure) {
  const { probe } = failure;
  if ("timeoutMs" in failure) return { probe, timeoutMs: failure.timeoutMs };
  if ("status" in failure)
    return { probe, status: failure.status, refusal: failure.refusal };
  return {
    probe,
    failure: typeof failure.code === "string" ? failure.code : failure.name,
  };
}

export function createDockerEnvironment(
  settings: ContainerSettings
): DockerEnvironment {
  return {
    settings,
    // 같은 컴퓨터의 Linux Docker Engine만 받는다. 이 컴퓨터에서 확인한 폴더와 중계 소켓이 컨테이너에 그대로 들어가야 하기 때문이다.
    async checkDaemon(signal) {
      // DOCKER_HOST가 없으면 지금 Docker context의 주소를 본다(ssh·tcp context도 다른 컴퓨터다).
      let host = process.env.DOCKER_HOST;
      if (!host) {
        const context = await runDocker(
          settings,
          ["context", "inspect", "--format", "{{.Endpoints.docker.Host}}"],
          daemonCommandLimitMs,
          signal
        );
        signal.throwIfAborted();
        if (context.code !== 0)
          throw new DockerEngineRefusal(
            "CONTEXT_UNREADABLE",
            "docker context could not be inspected",
            {
              cause: new DockerCommandFailure(
                "DAEMON_COMMAND_FAILED",
                dockerEnding(context),
                context
              ),
            }
          );
        host = context.stdout.trim();
      }
      if (!host.startsWith("unix://"))
        throw new DockerEngineRefusal(
          "NOT_LOCAL",
          "docker daemon is not on this computer"
        );
      const info = await runDocker(
        settings,
        ["info", "--format", "{{json .}}"],
        daemonCommandLimitMs,
        signal
      );
      signal.throwIfAborted();
      if (info.code !== 0)
        throw new DockerEngineRefusal(
          "DOCKER_UNAVAILABLE",
          "docker is not available",
          {
            cause: new DockerCommandFailure(
              "DAEMON_COMMAND_FAILED",
              dockerEnding(info),
              info
            ),
          }
        );
      let value: unknown;
      try {
        value = JSON.parse(info.stdout);
      } catch (unreadable) {
        throw new DockerEngineRefusal(
          "INFO_UNREADABLE",
          "docker info could not be read",
          { cause: unreadable }
        );
      }
      if (typeof value !== "object" || value === null || Array.isArray(value))
        throw new DockerEngineRefusal(
          "INFO_UNREADABLE",
          "docker info could not be read"
        );
      const parsed = value as Record<string, unknown>;
      if (parsed.OSType !== "linux")
        throw new DockerEngineRefusal(
          "NOT_LINUX",
          "docker daemon is not a Linux engine"
        );
      if (
        typeof parsed.OperatingSystem === "string" &&
        /docker desktop/i.test(parsed.OperatingSystem)
      )
        throw new DockerEngineRefusal(
          "DOCKER_DESKTOP",
          "Docker Desktop is not supported for isolated runs"
        );
      if (
        Array.isArray(parsed.SecurityOptions) &&
        parsed.SecurityOptions.some(
          (option) => typeof option === "string" && /rootless/.test(option)
        )
      )
        throw new DockerEngineRefusal(
          "ROOTLESS",
          "rootless Docker is not supported for isolated runs"
        );
      const image = await runDocker(
        settings,
        [
          "image",
          "inspect",
          "--format",
          '{{ index .Config.Labels "babojubot.runner" }}',
          settings.image,
        ],
        daemonCommandLimitMs,
        signal
      );
      signal.throwIfAborted();
      if (image.code !== 0)
        throw new DockerEngineRefusal(
          "IMAGE_MISSING",
          "runner image is missing",
          {
            cause: new DockerCommandFailure(
              "DAEMON_COMMAND_FAILED",
              dockerEnding(image),
              image
            ),
          }
        );
      if (image.stdout.trim() !== runnerVersion)
        throw new DockerEngineRefusal(
          "RUNNER_OUTDATED",
          "runner image is outdated; rebuild it with pnpm runner:build"
        );
    },
    /** 격리 검사 하나. 중계와 docker 클라이언트의 확인된 끝이 모두 나오면 검사가 끝나기 전에 쓰는 쪽 끝을 알린다. */
    probe(input, signal) {
      return trackProbeUsers((opened) =>
        probeIsolation(settings, input, signal, opened)
      );
    },
    async removeOrphans() {
      const listed = await runDocker(settings, [
        "ps",
        "-aq",
        "--filter",
        `label=babojubot.owner=${settings.owner}`,
      ]);
      if (listed.code !== 0)
        throw new DockerCommandFailure(
          "LEFTOVER_LIST_FAILED",
          `leftover containers could not be listed (${dockerEnding(listed)})`,
          listed
        );
      const failed: string[] = [];
      for (const id of listed.stdout
        .split("\n")
        .map((line) => line.trim())
        .filter(Boolean))
        switch (await removeContainer(settings, id)) {
          case "gone":
            break;
          case "kept":
          case "unknown":
            failed.push(id);
            cleanupList.accept(leftoverContainer(settings, id));
            break;
        }
      if (failed.length) throw notRemoved(failed);
    },
  };
}

/** 검사 하나. 중계의 끝과 docker 클라이언트의 끝은 따로 같은 자리에서 알린다. */
async function probeIsolation(
  settings: ContainerSettings,
  input: IsolationProbe,
  signal: AbortSignal,
  opened: (relay: OpenRelay, clientStopped: Promise<boolean>) => void
): Promise<IsolationProbeResult> {
  let clientStopped: PromiseWithResolvers<boolean> | undefined;
  try {
    const lease = reserveContainer(settings, "babojubot-probe");
    const relay = settings.relay.open({
      identity: { organizationId: "isolation-probe" },
      // 금지 목적지를 목록에 올려 두고도 주소 확인이 막는지 본다.
      required: input.forbidden.map((target) => ({
        host: target.host,
        port: target.port,
      })),
    });
    const stopped = Promise.withResolvers<boolean>();
    clientStopped = stopped;
    opened(relay, stopped.promise);
    let output: string | undefined;
    // 중계를 먼저 닫아, 컨테이너가 늦게 지워지거나 못 지워져도 그 사이 밖에 닿지 못하게 한다.
    await attemptAll(
      [
        async () => {
          await relay.ready;
          const launch: ContainerLaunch = {
            settings,
            mounts: [],
            labels: { probe: "1" },
            program: "node",
            env: {},
            relay: {
              identity: { organizationId: "isolation-probe" },
              required: [],
            },
          };
          const finished = await lease.launch(
            (name) =>
              runDocker(
                settings,
                dockerRunArgs(launch, {
                  name,
                  cwd: "/",
                  env: {},
                  args: ["-e", probeScript, JSON.stringify(input)],
                  relay: relay.directory,
                }),
                probeRunLimitMs,
                signal
              ),
            // 끄기를 확인하지 못한 docker 클라이언트는 아직 컨테이너를 만들 수 있다: 닫힘을 확인하지 못한 것이다.
            (running) =>
              running.then((ended) => {
                if (!clientEnded(ended.failure))
                  throw new DockerCommandFailure(
                    "CLIENT_NOT_CONFIRMED_STOPPED",
                    "the isolation probe's docker client was not confirmed stopped",
                    ended
                  );
              })
          );
          stopped.resolve(clientEnded(finished.failure));
          // 정리 단계가 먼저 던지면 이 실패의 끝남 코드·오류 출력이 사라진다. 본문에서 바로 검사한다.
          if (finished.code !== 0)
            throw new DockerCommandFailure(
              "PROBE_CONTAINER_FAILED",
              `isolation probe container failed (${dockerEnding(finished)})`,
              finished
            );
          output = finished.stdout;
        },
        () => relayClosed(relay, realClock),
        () => lease.end(),
      ],
      "the isolation probe could not finish"
    );
    if (output === undefined)
      invariantBroken("the isolation probe container did not run");
    const line = output
      .split("\n")
      .map((value) => value.trim())
      .filter(Boolean)
      .at(-1);
    let parsed: unknown;
    try {
      parsed = JSON.parse(line ?? "");
    } catch (unreadable) {
      throw new IsolationProbeUnreadable("json", { cause: unreadable });
    }
    const value = (
      typeof parsed === "object" && parsed !== null ? parsed : {}
    ) as Record<string, unknown>;
    if (
      !Array.isArray(value.interfaces) ||
      !value.interfaces.every((entry) => typeof entry === "string") ||
      !Array.isArray(value.reached) ||
      !value.reached.every(isTarget) ||
      !Array.isArray(value.proxied) ||
      !value.proxied.every(isTarget) ||
      typeof value.toolsReached !== "boolean" ||
      !Array.isArray(value.failures) ||
      !value.failures.every(isProbeFailure) ||
      typeof value.proxyEnv !== "boolean"
    )
      throw new IsolationProbeUnreadable("shape");
    // 컨테이너가 적어 보낸 실패다. 이 프로세스가 쥔 오류가 아니라 원인으로 넘기지 않고, 갈래마다의 code·상태·닫힘·기다린 시간을 필드로 적는다.
    const failures = value.failures as ProbeFailure[];
    for (const failure of failures)
      diagnostic(
        "warn",
        "isolation.probe-check-failed",
        "a check of the isolation probe failed",
        { fields: probeFailureFields(failure) }
      );
    return {
      interfaces: value.interfaces as string[],
      reached: value.reached as { host: string; port: number }[],
      proxied: value.proxied as { host: string; port: number }[],
      toolsReached: value.toolsReached && value.proxyEnv,
      unverified: [...new Set(failures.map((failure) => failure.probe))],
    };
  } finally {
    clientStopped?.resolve(false);
  }
}

export type IsolationProbe = {
  blocked: { host: string; port: number }[];
  forbidden: { host: string; port: number }[];
};
export type IsolationProbeResult = {
  interfaces: string[];
  reached: { host: string; port: number }[];
  /** 연결됨 200, 정책은 열었지만 목적지 연결 실패 502다. */
  proxied: { host: string; port: number }[];
  toolsReached: boolean;
  /** 하나라도 있으면 결과를 모르는 것이므로 안전하다고 보지 않는다(fail closed). */
  unverified: string[];
};
export type DockerEnvironment = {
  settings: ContainerSettings;
  checkDaemon(signal: AbortSignal): Promise<void>;
  probe(
    input: IsolationProbe,
    signal: AbortSignal
  ): Promise<IsolationProbeResult>;
  /** 돌아오면 이 제품 폴더의 컨테이너가 하나도 남지 않았음을 확인한 것이다. */
  removeOrphans(): Promise<void>;
};
