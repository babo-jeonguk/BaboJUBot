import type { Readable } from "node:stream";
import { callAttribution } from "@babojubot/process/call-arming";
import type { TreeStart } from "@babojubot/process";
import type { TieredOwner } from "@babojubot/process/test-cleanup";

// runtime은 공용 실행 둘로만 프로그램을 띄우므로(`product/no-direct-launch`) `./providers/start-process.ts`와 `@babojubot/process`를
// 대역으로 감싼다. `run`(`startProcess`)은 그 아래 `tree` 하나의 출력 처리 경계라 프로그램 수에 넣지 않고 끝만 본다.
// 띄우는 순간 지금의 실행 시도 문맥에 귀속하며, 타이머·promise 이어짐·입출력 콜백은 그것을 일으킨 실행 시도의 문맥에서 돈다.

/** 시작과 끝은 따로 들어 한쪽이 다른 쪽을 덮어쓰지 않는다. */
type Unconfirmed = { kind: "unconfirmed"; cause: unknown };

export type Launch = {
  kind: "run" | "tree" | "command";
  /** `run`은 그 아래 `tree`가 센다(`yes`로 둔다). */
  started: { kind: "pending" } | { kind: "yes" } | { kind: "no" } | Unconfirmed;
  /** `unconfirmed`는 끝 신호가 거절한 것이며 끝난 것으로 치지 않는다. */
  state: { kind: "running" } | { kind: "ended" } | Unconfirmed;
  end: Promise<void>;
};

/** `causes`는 확인 신호가 거절한 값이다. */
export type Problem =
  | { code: "NO_PROGRAM_STARTED" }
  | { code: "STARTED_DESPITE_NOTHING"; started: number }
  | {
      code: "START_UNCONFIRMED";
      unconfirmed: number;
      total: number;
      causes: unknown[];
    }
  | {
      code: "NOT_ENDED_AT_RETURN";
      notEnded: number;
      total: number;
      causes: unknown[];
    }
  | { code: "LATE_ACTIVITY"; owner: string; activity: unknown }
  | { code: "LATE_LAUNCH"; owner: string; launched: number; causes: unknown[] };

const programs = (n: number) => `${n} program${n === 1 ? "" : "s"}`;

function problemText(problem: Problem) {
  switch (problem.code) {
    case "NO_PROGRAM_STARTED":
      return "declares that its runs start programs, but this run started none";
    case "STARTED_DESPITE_NOTHING":
      return `declares that it starts nothing, but this run started ${programs(problem.started)}`;
    case "START_UNCONFIRMED":
      return `the start of ${problem.unconfirmed} of the ${problem.total} launches the run made could not be confirmed`;
    case "NOT_ENDED_AT_RETURN":
      return `${problem.notEnded} of the ${problem.total} launches the run made had not ended (or their end was not confirmed) when it returned`;
    case "LATE_ACTIVITY":
      return `${problem.owner} emitted an activity after the run returned: ${JSON.stringify(problem.activity)}`;
    case "LATE_LAUNCH":
      return `${problem.owner} launched ${programs(problem.launched)} after the run returned`;
  }
}

function problemCauses(problem: Problem) {
  switch (problem.code) {
    case "NO_PROGRAM_STARTED":
    case "STARTED_DESPITE_NOTHING":
    case "LATE_ACTIVITY":
      return [];
    case "START_UNCONFIRMED":
    case "NOT_ENDED_AT_RETURN":
    case "LATE_LAUNCH":
      return problem.causes;
  }
}

type ProgramWatchDetail =
  | { code: "NO_START_PROCESS" }
  | { code: "NOT_RETURNED"; owner: string }
  | Extract<Problem, { code: "LATE_ACTIVITY" }>
  | { code: "RUN_PROBLEMS"; what: string; problems: Problem[] };

function programWatchMessage(detail: ProgramWatchDetail) {
  switch (detail.code) {
    case "NO_START_PROCESS":
      return "the watched module has no startProcess, so the runs it starts would go unwatched";
    case "NOT_RETURNED":
      return `${detail.owner}: the run has not returned yet`;
    case "LATE_ACTIVITY":
      return problemText(detail);
    case "RUN_PROBLEMS":
      return `${detail.what}: ${detail.problems.map(problemText).join("; ")}`;
  }
}

/** 실행 시도 감시 도움의 실패: 감시할 것이 없는 모듈, 돌아오기 전의 판정, 돌아온 뒤의 활동, 정리에서 판정한 문제. */
export class ProgramWatchFailure extends Error {
  override readonly name = "ProgramWatchFailure";
  readonly code: ProgramWatchDetail["code"];
  readonly detail: ProgramWatchDetail;
  constructor(detail: ProgramWatchDetail, options?: ErrorOptions) {
    super(programWatchMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}

export type Owner = {
  name: string;
  readonly returned: boolean;
  launches: Launch[];
  lateLaunches: Launch[];
  activities: unknown[];
  late: unknown[];
  /** 돌아오기 전에는 없다. */
  readonly notEndedAtReturn: readonly Launch[] | undefined;
  /** 돌아온 뒤면 `late`에 남기고 거절한다(던짐). */
  record(activity: unknown): void;
  markReturned(): void;
};

/** `ended`만 끝난 것이다. */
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
      throw new ProgramWatchFailure({
        code: "LATE_ACTIVITY",
        owner: name,
        activity,
      });
    },
    markReturned() {
      returned = true;
      notEndedAtReturn = owner.launches.filter(endNotConfirmed);
    },
  };
  return owner;
}

const owners = callAttribution<Owner>();
/** 꺼낼 때 새 목록으로 바꿔 끼운다. */
const unowned = { list: [] as Launch[] };
const watched = { processModule: false, processPackage: false };

export function runAs<T>(owner: Owner, work: () => T): T {
  return owners.run(owner, work);
}

export function takeUnowned(): Launch[] {
  const taken = unowned.list;
  unowned.list = [];
  return taken;
}

type Attribution = { owner: Owner | undefined; unowned: Launch[] };

/** 돌아온 실행 시도면 그 실행 시도의 늦은 것으로, 문맥이 없으면 귀속 없음으로 둔다. */
function attribute(launch: Launch, { owner, unowned: list }: Attribution) {
  if (!owner) list.push(launch);
  else if (owner.returned) owner.lateLaunches.push(launch);
  else owner.launches.push(launch);
}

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

function closed(stream: Readable | null): Promise<void> {
  if (!stream || stream.closed) return Promise.resolve();
  return new Promise<void>((resolve) => stream.once("close", () => resolve()));
}

/** adapter보다 먼저 `done`에 붙으므로, adapter가 `done`을 기다린 뒤 돌아오면 그 전에 상태가 정해진다. */
export function watchPrograms<
  M extends { startProcess: (...args: never[]) => { done: Promise<unknown> } },
>(real: M): M {
  if (!("startProcess" in real))
    throw new ProgramWatchFailure({ code: "NO_START_PROCESS" });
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

type Left = { failure: unknown };
type Tree = {
  started: Promise<Pick<TreeStart, "kind">>;
  stop(...args: never[]): Promise<unknown>;
  stdout: Readable | null;
  stderr: Readable | null;
};

/** `launchTree`의 트리는 `stop()`이 이행하고 출력이 닫혔을 때 끝난 것이며, `stop()`을 부르지 않은 트리는 끝나지 않은 것이다. */
export function watchProcessPackage<
  M extends {
    launchTree: (...args: never[]) => Tree;
    runTree: (...args: never[]) => Promise<{ started: boolean }>;
    runForAnswer: (
      options: never,
      onLeft: (left: Left) => void
    ) => Promise<{ started: boolean }>;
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
        switch (start.kind) {
          case "running":
            launch.started = { kind: "yes" };
            return;
          case "not-started":
            launch.started = { kind: "no" };
            return;
          case "start-unknown":
            // 모름(`pending`)으로 둔다. 원인은 거절하는 `stop()`이 끝에 담는다.
            return;
        }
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
  const watchedCommand = <R extends { started: boolean }>(
    run: Promise<R>,
    at: Attribution,
    left: () => Left | undefined = () => undefined
  ) => {
    // 결과 하나가 시작과 끝을 함께 알린다. 이행하면 시작했는지를 적고, 거절하면(끝을 확인하지 못함, 출력이 열린 채 끝남, 띄우기 전에 던짐) 그 원인은
    // 끝에만 담는다. 시작은 모름(`pending`)으로 남아 같은 원인을 두 번 보고하지 않는다.
    const launch: Launch = launched(
      "command",
      run.then((result) => {
        launch.started = result.started ? { kind: "yes" } : { kind: "no" };
        // 답이 돌아왔어도 남은 프로그램이 있으면 끝난 것이 아니다.
        const unconfirmed = left();
        if (unconfirmed) throw unconfirmed.failure;
      }),
      { kind: "pending" },
      at
    );
    return run;
  };
  const runTree = ((...args: Parameters<M["runTree"]>) => {
    // 귀속 자리는 불린 순간(띄우기 전) 잡는다(tests/hoisted-state-at-call).
    const { list } = unowned;
    const at: Attribution = { owner: owners.current(), unowned: list };
    return watchedCommand(real.runTree(...args), at);
  }) as M["runTree"];
  const runForAnswer = ((
    options: Parameters<M["runForAnswer"]>[0],
    onLeft: (left: Left) => void
  ) => {
    // 귀속 자리는 불린 순간(띄우기 전) 잡는다(tests/hoisted-state-at-call).
    const { list } = unowned;
    const at: Attribution = { owner: owners.current(), unowned: list };
    let left: Left | undefined;
    const run = real.runForAnswer(options, (found) => {
      left = found;
      onLeft(found);
    });
    return watchedCommand(run, at, () => left);
  }) as M["runForAnswer"];
  return { ...real, launchTree, runTree, runForAnswer };
}

/** 보지 않는 채로 "프로그램 없음"이라고 판정하지 않는다. */
export function watchingPrograms(): boolean {
  return watched.processModule && watched.processPackage;
}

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

const causesOf = (launches: readonly Launch[]) =>
  launches.flatMap((launch) => [
    ...causeOf(launch.started),
    ...causeOf(launch.state),
  ]);

/** 확인하지 못한 시작·끝은 확인 신호가 거절한 값이 원인이다. 돌아오기 전에 부르면 던진다. */
export function settleProblems(
  owner: Owner,
  launches?: "programs" | "nothing"
): Problem[] {
  const ending = endProblems(owner);
  const started = owner.launches.filter(startedProgram).length;
  const problems: Problem[] = [];
  if (launches === "programs" && started === 0)
    problems.push({ code: "NO_PROGRAM_STARTED" });
  if (launches === "nothing" && started > 0)
    problems.push({ code: "STARTED_DESPITE_NOTHING", started });
  return [...problems, ...ending];
}

/** 시작했는지 모르면 끝났는지도 모른다. 돌아오기 전에 부르면 던진다. */
export function endProblems(owner: Owner): Problem[] {
  const notEnded = owner.notEndedAtReturn;
  if (notEnded === undefined)
    throw new ProgramWatchFailure({ code: "NOT_RETURNED", owner: owner.name });
  const total = owner.launches.length;
  const startCauses = owner.launches.flatMap((launch) =>
    causeOf(launch.started)
  );
  const problems: Problem[] = [];
  if (startCauses.length > 0)
    problems.push({
      code: "START_UNCONFIRMED",
      unconfirmed: startCauses.length,
      total,
      causes: startCauses,
    });
  // 돌아올 때 끝나지 않은 것은 지금 상태로 원인을 본다(돌아온 뒤 끝 신호가 거절했으면 그 원인).
  if (notEnded.length > 0)
    problems.push({
      code: "NOT_ENDED_AT_RETURN",
      notEnded: notEnded.length,
      total,
      causes: notEnded.flatMap((launch) => causeOf(launch.state)),
    });
  return problems;
}

/** 그 실행 시도를 얻기 전에 부른다: 정리는 늦게 맡긴 것부터 놓으므로 판정은 그 실행 시도의 끝 확인 뒤, 폴더 지우기 앞에 돈다. */
export function judgeAtCleanup(
  resources: Pick<TieredOwner, "own">,
  owner: Owner,
  what: string
) {
  resources.own(async () => {
    // 끝을 확인하지 못한 실행 시도는 돌아오지 않았을 수도 있다: 그때 `endProblems`가 던져 그것도 정리 실패로 남는다.
    const problems = [...endProblems(owner), ...lateProblems(owner)];
    if (problems.length > 0)
      throw new ProgramWatchFailure(
        { code: "RUN_PROBLEMS", what, problems },
        { cause: problems.flatMap(problemCauses) }
      );
  }, what);
}

export function lateProblems(owner: Owner): Problem[] {
  return [
    ...owner.late.map((activity): Problem => ({
      code: "LATE_ACTIVITY",
      owner: owner.name,
      activity,
    })),
    ...(owner.lateLaunches.length > 0
      ? [
          {
            code: "LATE_LAUNCH",
            owner: owner.name,
            launched: owner.lateLaunches.length,
            causes: causesOf(owner.lateLaunches),
          } satisfies Problem,
        ]
      : []),
  ];
}
