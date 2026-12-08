import type { Readable } from "node:stream";
import { callAttribution } from "@babojubot/process/call-arming";
import type { ResourceOwner } from "@babojubot/process/test-cleanup";

// 계약 시험(runtime-contract.ts)이 실행 시도가 띄운 것을 그 실행 시도에 귀속해 보고, 돌아온 뒤를 판정한다. 판정·활동 기록·수집과
// 귀속을 계약 시험 밖의 작은 단위로 떼어 program-watch-support.test.ts가 결함 사례로 시험한다(#294 외부 리뷰 1회차 SPEC-2,
// 2회차 SPEC-2-R1·REC-SPEC-1).
//
// 실행 시도 중 runtime이 프로그램을 띄우는 길은 `@babojubot/process`의 공용 실행 `launchTree`·`runTree` 둘뿐이다(lint
// `product/no-direct-launch`가 child_process·cross-spawn을 정해진 파일로 제한한다). 그 위에 `startProcess`(실행 시도, `done`이
// "프로그램이 끝나고 출력 처리도 끝났다"), `runProbe`·`runDocker`(짧은 확인 명령), Antigravity 설정 정리가 선다. 직접 띄우는
// `login.ts`의 대화형 로그인(`runLogin`)은 adapter와 서버가 부르지 않고, `@babojubot/process/recovery`는 서버 재시작 복구에서만
// 프로그램을 띄운다. 계약 시험 파일은 `./providers/process.ts`(`watchPrograms`)와 `@babojubot/process`(`watchProcessPackage`)를
// `vi.mock`으로 감싸 두 층을 모두 본다.
//
// 띄운 것은 세 가지로 센다. `tree`(공용 실행 `launchTree`)와 `command`(`runTree`)는 프로그램이고, 실제로 시작했는지(`started`)와
// 끝(`state`)을 따로 본다. `run`(`startProcess`)은 프로그램이 아니라 그 아래 `tree` 하나의 출력 처리 경계라 프로그램 수에 넣지 않고
// 끝만 본다. 띄우는 순간 지금의 실행 시도 문맥(공용 `callAttribution`)에 귀속한다. 타이머·promise 이어짐·입출력 콜백은 그것을
// 일으킨 실행 시도의 문맥에서 돈다.

/** 확인하지 못함과 그 원인(확인 신호가 거절한 값). 시작과 끝은 따로 들어 한쪽이 다른 쪽을 덮어쓰지 않는다. */
type Unconfirmed = { kind: "unconfirmed"; cause: unknown };

/** 띄운 것 하나. */
export type Launch = {
  kind: "run" | "tree" | "command";
  /** 실제로 시작했는지. `run`은 그 아래 `tree`가 센다(`yes`로 둔다). `unconfirmed`는 시작 결과가 거절해 시작했는지 모름. */
  started: { kind: "pending" } | { kind: "yes" } | { kind: "no" } | Unconfirmed;
  /** `running`은 아직 끝을 보지 못함, `ended`는 끝 신호를 봄, `unconfirmed`는 끝 신호가 거절함(끝난 것으로 치지 않는다). */
  state: { kind: "running" } | { kind: "ended" } | Unconfirmed;
  /** 상태가 정해지기를 기다린다(거절하지 않는다). */
  end: Promise<void>;
};

/** 판정이 찾은 문제 하나와 그것이 기댄 원인(확인하지 못한 시작·끝의 원인). 원인이 없는 문제는 빈 목록이다. */
export type Problem = { problem: string; causes: unknown[] };

/** 실행 시도(또는 준비 확인) 하나: 그것이 띄운 것과 낸 활동. 돌아온 뒤의 것은 따로 둔다. */
export type Owner = {
  name: string;
  readonly returned: boolean;
  /** 돌아오기 전에 띄운 것. */
  launches: Launch[];
  /** 돌아온 뒤에 띄운 것. */
  lateLaunches: Launch[];
  activities: unknown[];
  late: unknown[];
  /** 돌아올 때 끝나지 않았던 것. 돌아오기 전에는 없다. */
  readonly notEndedAtReturn: readonly Launch[] | undefined;
  /** 활동 하나를 기록한다. 돌아온 뒤면 `late`에 남기고 거절한다(던짐). */
  record(activity: unknown): void;
  /** 돌아왔다. 그 순간 끝나지 않은 것을 잡아 둔다. */
  markReturned(): void;
};

/** 띄운 것의 상태마다 돌아올 때 끝나지 않은 것으로 세는지. `ended`만 끝난 것이다. */
function endNotConfirmed(launch: Launch): boolean {
  switch (launch.state.kind) {
    case "ended":
      return false;
    case "running":
    case "unconfirmed":
      return true;
  }
}

export function newOwner(name: string): Owner {
  let returned = false;
  let notEndedAtReturn: readonly Launch[] | undefined;
  const owner: Owner = {
    name,
    get returned() {
      return returned;
    },
    launches: [],
    lateLaunches: [],
    activities: [],
    late: [],
    get notEndedAtReturn() {
      return notEndedAtReturn;
    },
    record(activity) {
      if (!returned) {
        owner.activities.push(activity);
        return;
      }
      owner.late.push(activity);
      throw new Error(
        `${name} emitted an activity after the run returned: ${JSON.stringify(activity)}`
      );
    },
    markReturned() {
      returned = true;
      notEndedAtReturn = owner.launches.filter(endNotConfirmed);
    },
  };
  return owner;
}

const owners = callAttribution<Owner>();
/** 어느 실행 시도에도 귀속되지 않고 띄운 것. 계약 시험은 시험마다 이것이 비어 있는지 본다(꺼낼 때 새 목록으로 바꿔 끼운다). */
const unowned = { list: [] as Launch[] };
const watched = { processModule: false, processPackage: false };

/** `work`와 그것이 일으킨 비동기 일을 `owner`의 문맥에서 돌린다. 그 안에서 띄운 것은 `owner`에 귀속된다. */
export function runAs<T>(owner: Owner, work: () => T): T {
  return owners.run(owner, work);
}

/** 귀속되지 않은 것을 꺼내고 비운다. */
export function takeUnowned(): Launch[] {
  const taken = unowned.list;
  unowned.list = [];
  return taken;
}

/** 띄운 순간 잡은 귀속 자리: 그 실행 시도 문맥(없으면 그때의 귀속 없음 목록). */
type Attribution = { owner: Owner | undefined; unowned: Launch[] };

/** 띄운 것 하나를 잡아 둔 귀속 자리에 넣는다. 돌아온 실행 시도면 그 실행 시도의 늦은 것으로, 문맥이 없으면 귀속 없음으로 둔다. */
function attribute(launch: Launch, { owner, unowned: list }: Attribution) {
  if (!owner) list.push(launch);
  else if (owner.returned) owner.lateLaunches.push(launch);
  else owner.launches.push(launch);
}

/** 끝 신호 하나로 띄운 것을 만든다. 이행하면 `ended`, 거절하면 `unconfirmed`. */
function launched(
  kind: Launch["kind"],
  ending: Promise<unknown>,
  started: Launch["started"],
  at: Attribution
): Launch {
  const launch: Launch = {
    kind,
    started,
    state: { kind: "running" },
    end: ending.then(
      () => {
        launch.state = { kind: "ended" };
      },
      (error: unknown) => {
        launch.state = { kind: "unconfirmed", cause: error };
      }
    ),
  };
  attribute(launch, at);
  return launch;
}

/** 흐름이 닫히면 이행한다. 없거나 이미 닫혔으면 바로 이행한다. */
function closed(stream: Readable | null): Promise<void> {
  if (!stream || stream.closed) return Promise.resolve();
  return new Promise<void>((resolve) => stream.once("close", () => resolve()));
}

/**
 * `vi.mock("./providers/process.ts", …)`의 factory에서 부른다. `startProcess`의 `done`(프로그램이 끝나고 출력 처리도 끝났다)을
 * `run`으로 본다. adapter보다 먼저 `done`에 붙으므로, adapter가 `done`을 기다린 뒤 돌아오면 그 전에 상태가 정해진다.
 */
export function watchPrograms<
  M extends { startProcess: (...args: never[]) => { done: Promise<unknown> } },
>(real: M): M {
  watched.processModule = true;
  const startProcess = ((...args: Parameters<M["startProcess"]>) => {
    // 귀속 자리는 불린 순간(띄우기 전) 잡는다(tests/hoisted-state-at-call).
    const { list } = unowned;
    const at: Attribution = { owner: owners.current(), unowned: list };
    const started = real.startProcess(...args);
    launched("run", started.done, { kind: "yes" }, at);
    return started;
  }) as M["startProcess"];
  return { ...real, startProcess };
}

type Tree = {
  started: Promise<{ kind: string }>;
  stop(...args: never[]): Promise<unknown>;
  stdout: Readable | null;
  stderr: Readable | null;
};

/**
 * `vi.mock("@babojubot/process", …)`의 factory에서 부른다. 공용 실행으로 띄운 것을 모두 본다. `launchTree`의 트리는 `started`가
 * `running`이면 시작한 것이고, `stop()`이 이행하고(트리 전체가 끝난 것을 확인) 출력이 닫혔을 때 끝난 것이다. `stop()`을 부르지 않은
 * 트리는 끝나지 않은 것이다. `runTree`는 결과의 `started`가 참이면 시작한 것이고, 결과가 이행했을 때 끝난 것이다.
 */
export function watchProcessPackage<
  M extends {
    launchTree: (...args: never[]) => Tree;
    runTree: (...args: never[]) => Promise<{ started: boolean }>;
  },
>(real: M): M {
  watched.processPackage = true;
  const launchTree = ((...args: Parameters<M["launchTree"]>) => {
    // 귀속 자리는 불린 순간(띄우기 전) 잡는다(tests/hoisted-state-at-call).
    const { list } = unowned;
    const at: Attribution = { owner: owners.current(), unowned: list };
    const tree = real.launchTree(...args);
    let markStopped!: () => void;
    let markStopFailed!: (error: unknown) => void;
    const stopped = new Promise<void>((resolve, reject) => {
      markStopped = resolve;
      markStopFailed = reject;
    });
    const launch = launched(
      "tree",
      Promise.all([stopped, closed(tree.stdout), closed(tree.stderr)]),
      { kind: "pending" },
      at
    );
    tree.started.then(
      (start) => {
        launch.started =
          start.kind === "running" ? { kind: "yes" } : { kind: "no" };
      },
      (error: unknown) => {
        launch.started = { kind: "unconfirmed", cause: error };
      }
    );
    // 받은 트리는 고치지 않는다. 같은 트리에 끄기의 결과만 기록하는 `stop`을 붙인 사본을 돌려준다(원래 `stop`을 그대로 부른다).
    return {
      ...tree,
      stop: ((...stopArgs: never[]) => {
        const stopping = tree.stop(...stopArgs);
        stopping.then(markStopped, markStopFailed);
        return stopping;
      }) as Tree["stop"],
    };
  }) as M["launchTree"];
  const runTree = ((...args: Parameters<M["runTree"]>) => {
    // 귀속 자리는 불린 순간(띄우기 전) 잡는다(tests/hoisted-state-at-call).
    const { list } = unowned;
    const at: Attribution = { owner: owners.current(), unowned: list };
    const run = real.runTree(...args);
    // 결과 하나가 시작과 끝을 함께 알린다. 이행하면 시작했는지를 적고, 거절하면(끝을 확인하지 못했거나 띄우기 전에 던짐) 그 원인은
    // 끝에만 담는다. 시작은 모름(`pending`)으로 남아 같은 원인을 두 번 보고하지 않는다.
    const launch: Launch = launched(
      "command",
      run.then((result) => {
        launch.started = result.started ? { kind: "yes" } : { kind: "no" };
      }),
      { kind: "pending" },
      at
    );
    return run;
  }) as M["runTree"];
  return { ...real, launchTree, runTree };
}

/** 이 파일이 두 층(`./providers/process.ts`, `@babojubot/process`)을 모두 보고 있는지. 보지 않는 채로 "프로그램 없음"이라고 판정하지 않는다. */
export function watchingPrograms(): boolean {
  return watched.processModule && watched.processPackage;
}

const programs = (n: number) => `${n} program${n === 1 ? "" : "s"}`;

/** 띄운 것이 실제로 시작한 프로그램인지. `run`은 출력 처리 경계라 프로그램이 아니고, `command`·`tree`는 시작했을 때만 센다. */
function startedProgram(launch: Launch): boolean {
  switch (launch.kind) {
    case "run":
      return false;
    case "command":
    case "tree":
      return confirmedStart(launch.started);
  }
}

function confirmedStart(started: Launch["started"]): boolean {
  switch (started.kind) {
    case "yes":
      return true;
    case "pending":
    case "no":
    case "unconfirmed":
      return false;
  }
}

/** 확인하지 못한 시작·끝이면 그 원인 하나를, 아니면 아무것도 돌려주지 않는다. */
function causeOf(check: Launch["started"] | Launch["state"]): unknown[] {
  switch (check.kind) {
    case "unconfirmed":
      return [check.cause];
    case "pending":
    case "yes":
    case "no":
    case "running":
    case "ended":
      return [];
  }
}

/** 띄운 것들의 확인하지 못한 시작과 끝의 원인. */
const causesOf = (launches: readonly Launch[]) =>
  launches.flatMap((launch) => [
    ...causeOf(launch.started),
    ...causeOf(launch.state),
  ]);

/**
 * 돌아온 실행 시도를 판정한다: 선언(`launches`, 주면)과 실제로 시작한 프로그램 수가 맞는지, 시작을 확인하지 못한 것이 있는지,
 * 돌아올 때 끝나지 않은 것이 있었는지. 문제를 하나씩 문장과 원인으로 돌려준다(확인하지 못한 시작·끝은 확인 신호가 거절한 값이
 * 원인이다). 없으면 빈 목록이다. 돌아오기 전에 부르면 던진다.
 */
export function settleProblems(
  owner: Owner,
  launches?: "programs" | "nothing"
): Problem[] {
  const ending = endProblems(owner);
  const started = owner.launches.filter(startedProgram).length;
  const problems: Problem[] = [];
  if (launches === "programs" && started === 0)
    problems.push({
      problem:
        "declares that its runs start programs, but this run started none",
      causes: [],
    });
  if (launches === "nothing" && started > 0)
    problems.push({
      problem: `declares that it starts nothing, but this run started ${programs(started)}`,
      causes: [],
    });
  return [...problems, ...ending];
}

/**
 * 돌아온 실행 시도가 띄운 것의 끝을 판정한다: 시작을 확인하지 못한 것(시작했는지 모르면 끝났는지도 모른다)과 돌아올 때 끝나지 않은
 * 것. 선언(`launches`)과 무관한 "끝났는가"만 본다. 정리 사슬(`judgeAtCleanup`)과 본문 판정(`settleProblems`)이 같이 쓴다. 돌아오기
 * 전에 부르면 던진다.
 */
export function endProblems(owner: Owner): Problem[] {
  const notEnded = owner.notEndedAtReturn;
  if (notEnded === undefined)
    throw new Error(`${owner.name}: the run has not returned yet`);
  const total = owner.launches.length;
  const startCauses = owner.launches.flatMap((launch) =>
    causeOf(launch.started)
  );
  const problems: Problem[] = [];
  if (startCauses.length > 0)
    problems.push({
      problem: `the start of ${startCauses.length} of the ${total} launches the run made could not be confirmed`,
      causes: startCauses,
    });
  // 돌아올 때 끝나지 않은 것은 지금 상태로 원인을 본다(돌아온 뒤 끝 신호가 거절했으면 그 원인).
  if (notEnded.length > 0)
    problems.push({
      problem: `${notEnded.length} of the ${total} launches the run made had not ended (or their end was not confirmed) when it returned`,
      causes: notEnded.flatMap((launch) => causeOf(launch.state)),
    });
  return problems;
}

/**
 * 실행 시도(또는 준비 확인) `owner`의 판정(띄운 것의 끝 `endProblems`, 돌아온 뒤의 일 `lateProblems`)을 시험 자원 소유자
 * `resources`의 정리에 맡긴다. 그 실행 시도를 얻기 전에 부른다: 정리는
 * 늦게 맡긴 것부터 놓으므로 판정은 그 실행 시도의 끝 확인 뒤, 폴더 지우기 앞에 돈다. 문제가 있으면 정리 실패로 남아 폴더를 남긴다.
 * 본문이 판정 전에 실패해도 같은 판정이 돈다.
 */
export function judgeAtCleanup(
  resources: Pick<ResourceOwner, "own">,
  owner: Owner,
  what: string
) {
  resources.own(async () => {
    // 끝을 확인하지 못한 실행 시도는 돌아오지 않았을 수도 있다: 그때 `endProblems`가 던져 그것도 정리 실패로 남는다.
    const problems = [...endProblems(owner), ...lateProblems(owner)];
    if (problems.length > 0)
      throw new Error(
        `${what}: ${problems.map(({ problem }) => problem).join("; ")}`,
        { cause: problems.flatMap(({ causes }) => causes) }
      );
  }, what);
}

/** 돌아온 뒤에 생긴 일(활동, 띄운 것)을 문장과 원인으로 돌려준다. 시험이 끝날 때 본다. */
export function lateProblems(owner: Owner): Problem[] {
  return [
    ...owner.late.map((activity) => ({
      problem: `${owner.name} emitted an activity after the run returned: ${JSON.stringify(activity)}`,
      causes: [],
    })),
    ...(owner.lateLaunches.length > 0
      ? [
          {
            problem: `${owner.name} launched ${programs(owner.lateLaunches.length)} after the run returned`,
            causes: causesOf(owner.lateLaunches),
          },
        ]
      : []),
  ];
}
