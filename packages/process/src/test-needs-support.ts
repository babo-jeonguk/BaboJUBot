// 시험이 필요로 하는 동작의 이름과, 없어서 건너뛴 시험이 보고서에 남기는 기록. 러너마다의 입구(vitest·node:test의 `needs`, Playwright의
// `requires`)와 보고서 판정기가 같은 표를 쓴다. 러너를 불러오지 않는다.

export const testSystems = ["linux", "macos", "windows"] as const;
export type TestSystem = (typeof testSystems)[number];

type Definition = {
  what: string;
  /** 이 동작이 없는 OS. 그 밖의 OS에서 없다는 기록은 판정기가 거절한다(재서 아는 것은 잰 결과를 받는다). */
  missingOn: readonly TestSystem[];
};
type ProbedDefinition = Definition & {
  /** CI가 `1`로 두면 없을 때 건너뛰지 않고 실패한다. */
  variable: `BABOJUBOT_REQUIRE_${string}`;
};

/** 운영체제의 동작. 없는 OS마다 실제로 해 보는 시험이 표와 견준다(test-needs-support.test.ts). */
const osBehaviours = {
  "file-path-socket": {
    what: "파일 경로로 듣는 소켓",
    missingOn: ["windows"],
  },
  "loopback-range": {
    what: "127.0.0.1 말고도 설정 없이 듣는 127.0.0.0/8의 주소",
    missingOn: ["macos"],
  },
  fifo: { what: "파일 시스템의 FIFO", missingOn: ["windows"] },
  procfs: {
    what: "프로세스와 열린 파일을 보여 주는 /proc",
    missingOn: ["macos", "windows"],
  },
  "signal-handling": {
    what: "받은 신호를 프로그램이 처리·무시하거나 멈추는 것",
    missingOn: ["windows"],
  },
  "process-groups": {
    what: "프로세스 그룹과 세션",
    missingOn: ["windows"],
  },
  "posix-open-errors": {
    what: "위 칸의 링크 순환과 폴더 아님을 ELOOP·ENOTDIR로 알리는 열기",
    missingOn: ["windows"],
  },
  "replacing-an-open-file": {
    what: "열린 파일의 자리를 다른 파일로 바꾸는 이름 바꾸기",
    missingOn: ["windows"],
  },
  "no-follow-open": {
    what: "링크를 따라가지 않는 열기(O_NOFOLLOW)",
    missingOn: ["windows"],
  },
  "posix-shell": { what: "/bin/sh", missingOn: ["windows"] },
  "execute-permission": {
    what: "실행 권한이 없는 파일을 띄우지 않는 것",
    missingOn: ["windows"],
  },
  "closing-standard-input": {
    what: "프로그램이 자기 표준 입력을 닫는 것",
    missingOn: ["windows"],
  },
  "unblocked-pipe-writes": {
    what: "읽는 쪽이 늦어도 표준 출력·오류 파이프의 쓰기에서 멈추지 않는 것",
    missingOn: ["windows"],
  },
  "writing-while-reading-a-pipe": {
    what: "Node.js 프로그램이 물려받은 통로 하나에서 읽기를 기다리는 동안 그 통로에 쓰는 것",
    missingOn: ["windows"],
  },
  "quotes-in-file-names": {
    what: "따옴표와 탭·줄바꿈이 든 파일 이름",
    missingOn: ["windows"],
  },
} as const satisfies Record<string, Definition>;

/** 그 OS에 고른 제품의 구현. OS에 기술이 없다는 뜻이 아니다. */
const productRoutes = {
  "docker-isolation": {
    what: "Docker 격리 실행(docs/providers.md)",
    missingOn: ["windows"],
  },
  "windows-job": {
    what: "Windows 묶음(Job Object)으로 트리를 끄는 실행기",
    missingOn: ["linux", "macos"],
  },
  "posix-tree-cleanup": {
    what: "프로세스 그룹으로 트리를 끄고 실행 표식으로 남은 것을 찾는 실행기",
    missingOn: ["windows"],
  },
  "ending-found-programs": {
    what: "기록이나 표식으로만 찾은 프로그램도 끄는 실행기",
    missingOn: ["macos"],
  },
  "telling-found-programs": {
    what: "기록이나 표식으로만 찾은 프로그램은 끄지 않고 남았다고 답하는 실행기",
    missingOn: ["linux", "windows"],
  },
  "orphan-adoption": {
    what: "트리의 고아를 거두는 실행기(subreaper)",
    missingOn: ["macos", "windows"],
  },
} as const satisfies Record<string, Definition>;

/** 이 컴퓨터에서 재서 아는 것(`probeEnvironment`). */
const probed = {
  "file-links": {
    what: "파일 링크",
    missingOn: [],
    variable: "BABOJUBOT_REQUIRE_FILE_LINKS",
  },
  "hard-links": {
    what: "하드 링크",
    missingOn: [],
    variable: "BABOJUBOT_REQUIRE_HARD_LINKS",
  },
  "short-file-names": {
    what: "Windows 8.3 짧은 이름",
    missingOn: ["linux", "macos"],
    variable: "BABOJUBOT_REQUIRE_WINDOWS_SHORT_NAMES",
  },
  "unwritable-by-mode": {
    what: "파일 권한으로 쓰기를 막는 것",
    missingOn: [],
    variable: "BABOJUBOT_REQUIRE_PERMISSION_DENIAL",
  },
  "unreadable-by-mode": {
    what: "권한 비트로 파일 읽기를 막는 것",
    missingOn: ["windows"],
    variable: "BABOJUBOT_REQUIRE_PERMISSION_DENIAL",
  },
  python: {
    what: "python3 명령(실제 터미널 pty와 자기 신호 raise_signal)",
    missingOn: ["windows"],
    variable: "BABOJUBOT_REQUIRE_PYTHON",
  },
  "docker-engine": {
    what: "Linux 컨테이너를 돌리는 Docker 엔진과 시험 이미지",
    missingOn: ["macos", "windows"],
    variable: "BABOJUBOT_REQUIRE_DOCKER",
  },
  "systemd-scope": {
    what: "systemd 사용자 scope",
    missingOn: ["macos", "windows"],
    variable: "BABOJUBOT_REQUIRE_SYSTEMD_SCOPE",
  },
  "linkless-disk": {
    what: "링크를 모르는 실제 디스크",
    missingOn: [],
    variable: "BABOJUBOT_REQUIRE_NO_LINK_DIR",
  },
  "dual-stack-listening": {
    what: "`::`로 들은 소켓이 [::1]과 127.0.0.1을 모두 받는 것",
    missingOn: [],
    variable: "BABOJUBOT_REQUIRE_DUAL_STACK",
  },
  curl: {
    what: "curl",
    missingOn: [],
    variable: "BABOJUBOT_REQUIRE_CURL",
  },
  opencode: {
    what: "실제 OpenCode CLI",
    missingOn: [],
    variable: "BABOJUBOT_REQUIRE_OPENCODE",
  },
} as const satisfies Record<string, ProbedDefinition>;

export type FixedNeed = keyof typeof osBehaviours | keyof typeof productRoutes;
export type ProbedNeed = keyof typeof probed;
export type Need = FixedNeed | ProbedNeed;

const definitions = {
  ...osBehaviours,
  ...productRoutes,
  ...probed,
} as const satisfies Record<Need, Definition>;
export const probedNeed = (need: ProbedNeed): ProbedDefinition => probed[need];
/** CI가 필수로 둘 수 있는 필요조건의 변수. */
export const requiredVariables = Object.values(probed).map(
  ({ variable }) => variable
);
export const osBehaviourNames = Object.keys(osBehaviours).filter(
  (name): name is keyof typeof osBehaviours => Object.hasOwn(osBehaviours, name)
);

/** 건너뛴 시험이 보고서에 남기는 까닭: 무엇이 어느 OS에 없었는가. */
export type SkipRecord = { need: Need; system: TestSystem; detail?: string };

/** 잰 결과: 쓸 수 있으면 그 값, 없으면 건너뛸 까닭. */
export type Probed<T> =
  { value: T; absent?: undefined } | { value?: undefined; absent: SkipRecord };

/** 시험의 입구가 받는 필요조건. 이름만으로 정해지는 것과 재어 온 것뿐이다. */
export type Requirement = FixedNeed | Probed<unknown>;

/** 시험을 돌리는 세 운영체제(Linux, macOS, Windows)가 아니다. */
export class NotATestSystem extends Error {
  override readonly name = "NotATestSystem";
  readonly platform: string;
  constructor(platform: string) {
    super(`tests do not run on ${platform}`);
    this.platform = platform;
  }
}

export function testSystem(
  platform: NodeJS.Platform = process.platform
): TestSystem {
  switch (platform) {
    case "linux":
      return "linux";
    case "darwin":
      return "macos";
    case "win32":
      return "windows";
    default:
      throw new NotATestSystem(platform);
  }
}

export const missingOn = (need: Need, system: TestSystem): boolean =>
  definitions[need].missingOn.some((each) => each === system);

/** 이 필요조건 때문에 건너뛸 까닭. 돌 수 있으면 없다. */
export function absenceOf(
  requirement: Requirement,
  system: TestSystem = testSystem()
): SkipRecord | undefined {
  if (typeof requirement !== "string") return requirement.absent;
  return missingOn(requirement, system)
    ? { need: requirement, system }
    : undefined;
}

declare const declared: unique symbol;
/** 글만 받는 러너(node:test의 `skip`, Playwright의 까닭)에 넘기는 기록. 손으로 쓴 글은 이 형이 아니다. */
export type SkipText = string & { readonly [declared]: true };

/** 건너뛴 까닭으로 읽히지 않는 기록이다. */
export class SkipRecordInvalid extends Error {
  override readonly name = "SkipRecordInvalid";
  readonly code = "SKIP_RECORD_INVALID";
  readonly record: SkipRecord;
  constructor(record: SkipRecord) {
    super(`not a skip record: ${JSON.stringify(record)}`);
    this.record = record;
  }
}

const isSkipText = (text: string): text is SkipText =>
  isRecord(readSkipText(text));

export function skipText(record: SkipRecord): SkipText {
  const text = JSON.stringify(record);
  if (!isSkipText(text)) throw new SkipRecordInvalid(record);
  return text;
}

/** 러너가 넘겨준 글에서 기록을 읽는다. 기록이 아닌 글은 까닭이 없는 것이다. */
export function readSkipText(text: unknown): unknown {
  if (typeof text !== "string") return undefined;
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    if (error instanceof SyntaxError) return undefined;
    throw error;
  }
}

/** 보고서의 시험 하나에서 건너뜀에 관한 것. 값은 파일에서 온 그대로라 모양을 여기서 본다. */
export type ReportedSkip = {
  skipped: boolean;
  record: unknown;
  /** 파일 경계 시험이 남긴 사례의 결과. */
  cases?: unknown;
};

export type SkipProblem =
  | { code: "SKIP_UNDECLARED" }
  | { code: "SKIP_RECORD_INVALID"; record: unknown }
  | { code: "SKIP_NOT_ALLOWED"; record: SkipRecord }
  | { code: "CASE_UNVERIFIED"; id: unknown; detail: unknown };

const isRecord = (value: unknown): value is SkipRecord => {
  if (typeof value !== "object" || value === null) return false;
  const { need, system, detail }: Partial<Record<keyof SkipRecord, unknown>> =
    value;
  return (
    typeof need === "string" &&
    Object.hasOwn(definitions, need) &&
    testSystems.some((each) => each === system) &&
    (detail === undefined || typeof detail === "string")
  );
};

type Case = { id?: unknown; outcome?: unknown; detail?: unknown };
const casesIn = (cases: unknown): Case[] => {
  const listed: unknown[] = Array.isArray(cases) ? cases : [];
  return listed.filter((each) => typeof each === "object" && each !== null);
};

function skipProblem(
  { skipped, record }: ReportedSkip,
  cases: readonly Case[],
  system: TestSystem
): SkipProblem | undefined {
  if (record === undefined)
    // 사례의 `n/a`는 그 볼륨이나 OS에 없다고 잰 것이라 그대로 선언이다.
    return !skipped || cases.some(({ outcome }) => outcome === "n/a")
      ? undefined
      : { code: "SKIP_UNDECLARED" };
  if (!skipped || !isRecord(record))
    return { code: "SKIP_RECORD_INVALID", record };
  const allowed =
    record.system === system &&
    (Object.hasOwn(probed, record.need) || missingOn(record.need, system));
  return allowed ? undefined : { code: "SKIP_NOT_ALLOWED", record };
}

/** `system`에서 돈 시험 하나의 건너뜀에 문제가 있는가. 건너뛰지 않은 시험도 본다. */
export function skipProblems(
  reported: ReportedSkip,
  system: TestSystem
): SkipProblem[] {
  const cases = casesIn(reported.cases);
  const problem = skipProblem(reported, cases, system);
  return [
    ...(problem === undefined ? [] : [problem]),
    ...cases
      .filter(({ outcome }) => outcome === "unverified")
      .map(
        ({ id, detail }) => ({ code: "CASE_UNVERIFIED", id, detail }) as const
      ),
  ];
}

/** 판정기가 문제 앞의 위치 뒤에 붙이는 글. */
export function skipProblemText(problem: SkipProblem): string {
  switch (problem.code) {
    case "SKIP_UNDECLARED":
      return "skipped without declaring what it needs";
    case "SKIP_RECORD_INVALID":
      return `carries a skip record that says nothing: ${JSON.stringify(problem.record)}`;
    case "SKIP_NOT_ALLOWED":
      return `skipped for want of ${problem.record.need} on ${problem.record.system}, which this system does not lack`;
    case "CASE_UNVERIFIED":
      return `could not check case ${String(problem.id)}: ${String(problem.detail)}`;
  }
}
