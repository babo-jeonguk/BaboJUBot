import { hasErrorCode, type RuntimeAdapter } from "@babojubot/contracts";
// 이 파일을 부르는 경계 대역이 "@babojubot/process"를 갈음하므로 그 입구에서 값을 읽으면 모듈 읽기가 서로를 기다린다.
// 이 파일을 부르는 경계 대역이 "@babojubot/process"를 갈음하므로 그 입구의 값은 대역이 받은 진짜 모듈에서 읽는다(여기서 읽으면 모듈 읽기가 서로를 기다린다).
import type { LaunchedTree, TreeStopFailure } from "@babojubot/process";
import {
  callArming,
  type ArmingOwner,
  type TieredArmingOwner,
} from "@babojubot/process/call-arming";
import {
  isTieredCall,
  type Acquiring,
  type ResourceOwner,
  type StageDeadline,
  type TieredOwner,
} from "@babojubot/process/test-cleanup";
import { stageTierMs, type Deadline } from "@babojubot/process/test-support";
import { stagedCall, type StagedLimits } from "@babojubot/process/staged-call";
import { callPlanOf } from "./call-plans.ts";
import { callUsersEnded, usersEndedOf } from "./users-ended.ts";
import { usersEnded } from "./process.ts";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 맡긴 실행 시도가 끝나 `done`을 내기까지. */
    PROVIDER_RUN_DONE: Record<string, never>;
    /** 맡긴 트리를 실제로 끄기까지. */
    PROVIDER_TREE_STOP: Record<string, never>;
  }
}

type StoppableTree = Pick<LaunchedTree, "stop">;
type TreeStop = {
  stopMs: number;
  TreeStopFailure: typeof TreeStopFailure;
};
/**
 * 대역을 건 시험 파일에서는 `providerOwnership`을 처음 붙인 소유자 하나가 트리를 맡는다. 둘째 소유자에 붙이면 어느 정리가 맡는지 모르게 되므로 던진다.
 * 모듈 상태는 vitest가 시험 파일마다 새로 읽는다.
 */
let treeOwner:
  (<T extends StoppableTree>(launch: () => T, stop: TreeStop) => T) | undefined;
let boundary = false;

/**
 * 시험 파일에서 `vi.mock("@babojubot/process", async (original) => (await import("./test-folders.ts")).owningLaunchTree(await original()))`로 건다.
 * 트리마다 그 파일의 트리 주인에 먼저 등록한 뒤 띄우고, 맡을 소유자가 없거나 그 정리가 이미 시작됐으면 띄우지 않고 던진다.
 */
export function owningLaunchTree<
  P extends {
    launchTree: (...args: never[]) => StoppableTree;
    treeStopMs: number;
    reportAfter: (innerMs: number) => number;
    TreeStopFailure: typeof TreeStopFailure;
  },
>(real: P): P {
  boundary = true;
  const launchTree = ((...args: Parameters<P["launchTree"]>) => {
    if (!treeOwner)
      throw new ProviderOwnershipFailure({ code: "NO_TREE_OWNER" });
    return treeOwner(() => real.launchTree(...args), {
      stopMs: real.reportAfter(real.treeStopMs),
      TreeStopFailure: real.TreeStopFailure,
    });
  }) as P["launchTree"];
  return { ...real, launchTree };
}

/**
 * 정리는 트리마다 실제 끄기 결과를 판정해 성공(트리 전체와 감독 실행기의 끝)만 통과한다. `TREE_LEFT` 답은 실행기가 끝난 뒤에만 오므로 `expectStop`으로 받는다.
 * 그때 확인되는 것은 실행기의 끝뿐이라 남은 프로그램의 끝은 그 장면이 따로 맡은 정리가 확인한다.
 * `failProductStop`은 제품에 실패로 답하는 끄기를 주며, 제품이 그것을 부르지 않았거나 인수를 넘겼으면 장면의 정리가 실패한다.
 */
type TreeScene = {
  expectStop?: "TREE_LEFT";
  failProductStop?: "without-stopping" | "after-stopping";
};

type Provider = {
  adapter: RuntimeAdapter;
  listModels?: (signal: AbortSignal) => Promise<unknown>;
};

type OwnedCall<F> = F extends (...args: infer A) => Promise<infer R>
  ? (...args: A) => Acquiring<R>
  : F;

/** 획득은 제품 형의 하위형이라 제품 코드에 그대로 넘기고, 기대한 거절은 소유자의 `rejection`으로 받는다. */
type OwnedAdapter = Omit<
  RuntimeAdapter,
  "execute" | "checkReadiness" | "precompact" | "steer"
> & {
  execute: OwnedCall<RuntimeAdapter["execute"]>;
  checkReadiness: OwnedCall<RuntimeAdapter["checkReadiness"]>;
  precompact?: OwnedCall<NonNullable<RuntimeAdapter["precompact"]>>;
  steer?: OwnedCall<NonNullable<RuntimeAdapter["steer"]>>;
};

export type OwnedProvider<T extends Provider> = {
  [K in keyof T]: K extends "adapter"
    ? OwnedAdapter
    : K extends "listModels"
      ? OwnedCall<T[K]>
      : T[K];
};

/**
 * 멈춤 신호 뒤 그 호출이 돌아오기까지의 제품 상한(이름 식)이다.
 * 소유자 기본값으로 조용히 줄어들지 않게 기본값이 없으며, 연결에 있는 호출의 상한이 없으면 맡길 때 던진다.
 */
export type CallLimits = {
  execute: number;
  /** 실행 호출이 설비를 더 쓰지 않게 되기까지(컨테이너로 돌면 지우기 전까지). 있으면 계획을 낸 호출을 단계로 맡긴다. */
  executeUsers?: number;
  checkReadiness: number;
  precompact?: number;
  listModels?: number;
  /** 끼워 넣기는 멈춤 신호를 받지 않아 스스로 끝나기를 기다린다. */
  steer?: number;
};

type ProviderOwner = Pick<
  ResourceOwner,
  "acquire" | "own" | "atClose" | "within"
>;
type TieredProviderOwner = TieredOwner;
type Waiting = <V>(
  promise: Promise<V>,
  code: "PROVIDER_RUN_DONE" | "PROVIDER_TREE_STOP",
  what: string
) => Promise<V>;

/**
 * 두 소유자의 차이를 이 한 곳에 둔다. `call`은 정리가 멈추고 그 끝을 `endMs` 안에 확인하는 호출, `steer`는 신호 없이 스스로 끝나는
 * 호출, `held`는 놓기를 `releaseMs` 안에서 기다리는 손잡이다. 티어 소유자는 호출의 본문 상한(`cap`)과 멈춘 뒤의 끝을 따로 받는다.
 */
type OwnerFace = {
  call<R>(
    start: (stop: AbortSignal) => Promise<R>,
    endMs: number,
    cap: number,
    what: string
  ): Acquiring<R>;
  steer<R>(start: () => Promise<R>, ms: number): Acquiring<R>;
  held<T>(
    start: () => T,
    release: (value: T, wait: Waiting) => Promise<unknown>,
    what: string,
    releaseMs: number
  ): T;
  own(step: () => Promise<unknown>, what: string): void;
  /** 티어 소유자만: 쓰는 쪽의 끝 뒤에 다른 것을 놓는 호출. */
  stagedCall?<R>(
    start: (
      stop: AbortSignal,
      handOver: (usersEnded: Promise<unknown>) => void
    ) => Promise<R>,
    limits: StagedLimits,
    what: string
  ): Acquiring<R>;
};

function untieredFace(folders: ProviderOwner): OwnerFace {
  const waiting =
    (deadline: Deadline): Waiting =>
    (promise, code, what) =>
      deadline.within(promise, what, { code });
  return {
    call: (start, endMs, _cap, what) => {
      const stop = new AbortController();
      folders.atClose(() => stop.abort());
      return folders.acquire(() => start(stop.signal), "ends by itself", what, {
        startMs: endMs,
      });
    },
    steer: (start, ms) =>
      folders.acquire(start, "ends by itself", "a provider steer", {
        startMs: ms,
      }),
    held: (start, release, what, releaseMs) =>
      folders.acquire(
        start,
        (value, deadline) => release(value, waiting(deadline)),
        what,
        { releaseMs }
      ),
    own: (step, what) => folders.own(() => step(), what),
  };
}

function tieredFace(folders: TieredProviderOwner): OwnerFace {
  const waiting =
    (deadline: StageDeadline): Waiting =>
    (promise, code) =>
      deadline.within(promise, code);
  return {
    call: (start, endMs, cap, what) =>
      folders.acquire(
        (stop: AbortSignal) => start(stop),
        "ends by itself",
        what,
        { cap, cancel: { endMs } }
      ),
    // 신호가 없어 정리는 그 끝만 확인한다: 그 상한이 본문이 기다리는 상한이다.
    steer: (start, ms) =>
      folders.acquire(() => start(), "ends by itself", "a provider steer", {
        cap: ms,
      }),
    held: (start, release, what, releaseMs) =>
      folders.acquire(
        start,
        (value, deadline) => release(value, waiting(deadline)),
        what,
        { releaseCap: releaseMs }
      ),
    own: (step, what) => folders.own(() => step(), what),
    stagedCall: (start, limits, what) =>
      stagedCall(folders, start, what, limits),
  };
}

/** 실행 시도가 설비를 더 쓰지 않게 되기까지(`usersMs`)를 함께 주면 단계로 맡긴다. 쓰는 쪽의 끝은 기본으로 그 실행 시도의 것이다. */
export type StagedRunLimits<T> = {
  endMs: number;
  usersMs: number;
  usersOf?: (run: T) => Promise<unknown>;
};

type LimitedCall = "precompact" | "listModels" | "steer";

type ProviderOwnershipDetail =
  | { code: "NO_CALL_LIMIT"; call: LimitedCall }
  | { code: "RUN_BROKEN" }
  | { code: "NO_TREE_OWNER" }
  | { code: "TREE_OWNER_ALREADY_ATTACHED" }
  | { code: "TREE_BOUNDARY_MISSING" }
  | { code: "STOP_NOT_CALLED" }
  | { code: "STOP_ARGUMENTS"; argumentCounts: number[] };

function providerOwnershipMessage(detail: ProviderOwnershipDetail) {
  switch (detail.code) {
    case "NO_CALL_LIMIT":
      return `the provider has ${detail.call} but no end limit was given for it (CallLimits.${detail.call})`;
    case "RUN_BROKEN":
      return "the run attempt ended without confirming that its programs and their cleanup ended (broken); its folder is kept";
    case "NO_TREE_OWNER":
      return "no test folder owns the trees launched in this file; attach providerOwnership(owner) before launching";
    case "TREE_OWNER_ALREADY_ATTACHED":
      return "a test file with the launchTree boundary double attaches providerOwnership to one owner; a second one would leave it unclear which cleanup owns the trees";
    case "TREE_BOUNDARY_MISSING":
      return "this owner does not own launched trees: the file needs the launchTree boundary double (owningLaunchTree) and one providerOwnership(owner)";
    case "STOP_NOT_CALLED":
      return "the product never called the failing tree stop";
    case "STOP_ARGUMENTS":
      return `the product called the failing tree stop with arguments: ${JSON.stringify(detail.argumentCounts)}`;
  }
}

/** 프로바이더 소유 도움(`providerOwnership`)의 실패: 끝 상한이 없는 호출, 끝을 확인하지 못한 실행 시도. */
export class ProviderOwnershipFailure extends Error {
  override readonly name = "ProviderOwnershipFailure";
  readonly code: ProviderOwnershipDetail["code"];
  readonly detail: ProviderOwnershipDetail;
  constructor(detail: ProviderOwnershipDetail) {
    super(providerOwnershipMessage(detail));
    this.code = detail.code;
    this.detail = detail;
  }
}

function limitOf(limits: CallLimits, call: LimitedCall) {
  const ms = limits[call];
  if (ms === undefined)
    throw new ProviderOwnershipFailure({ code: "NO_CALL_LIMIT", call });
  return ms;
}

/**
 * 맡긴 것은 정리가 늦게 맡긴 것부터 멈추고 끝나기를 기다린 뒤에만 폴더를 지운다.
 * @untiered
 */
export function providerOwnership(folders: ProviderOwner): ProviderOwnership;
/** 티어 소유자: 호출은 본문 상한 `step`(준비 확인은 `boot`) 안에 기다리고, 정리는 멈춘 뒤 그 끝을 호출 상한 안에 확인한다. */
export function providerOwnership(
  folders: TieredProviderOwner
): ProviderOwnership;
export function providerOwnership(
  ...args: readonly [ProviderOwner] | readonly [TieredProviderOwner]
) {
  if (isTieredCall(args)) return ownershipOn(tieredFace(args[0]), args[0]);
  const [owner] = args;
  return ownershipOn(untieredFace(owner), owner);
}
type ProviderOwnership = ReturnType<typeof ownershipOn>;

function ownershipOn(face: OwnerFace, arming: ArmingOwner | TieredArmingOwner) {
  /** 트리 장면은 그 시험이 부른 호출의 문맥에 묶는다. 앞 시험의 획득이 일으킨 늦은 띄우기는 닫힌 회차를 찾아 던지고, 어느 획득 문맥에도 없는 띄우기만 장면 없이 맡는다. */
  const sceneCalls = callArming<
    { scene: TreeScene; calls: unknown[][] },
    ArmingOwner | TieredArmingOwner
  >();
  const ownLaunchedTree = <T extends StoppableTree>(
    launch: () => T,
    { stopMs, TreeStopFailure }: TreeStop,
    { expectStop, failProductStop }: TreeScene,
    calls: unknown[][] = []
  ): T => {
    const tree = face.held(
      launch,
      async (launched, wait) => {
        try {
          await wait(
            launched.stop(),
            "PROVIDER_TREE_STOP",
            "the launched tree to stop"
          );
        } catch (error) {
          // 오류의 `code`만 본다. 코드 없이 이름만 같은 오류는 장면이 선언한 답이 아니다.
          if (expectStop !== undefined && hasErrorCode(expectStop)(error))
            return;
          throw error;
        }
      },
      "a launched tree, by its real stop",
      stopMs
    );
    if (!failProductStop) return tree;
    return {
      ...tree,
      stop: async (...received: Parameters<T["stop"]>) => {
        calls.push(received);
        if (failProductStop === "after-stopping") await tree.stop(...received);
        // 실제 끄기가 남은 프로그램을 알릴 때와 같은 모양이다(@babojubot/process `supervised.ts`).
        throw new TreeStopFailure(
          "TREE_LEFT",
          "programs of this tree did not end (left: 1 (the tree did not end))",
          {
            left: "1 (the tree did not end)",
            leftReason: "TREE_NOT_ENDED",
          }
        );
      },
    };
  };
  const ownTree = <T extends StoppableTree>(
    launch: () => T,
    stop: TreeStop
  ): T => {
    const armed = sceneCalls.current();
    return ownLaunchedTree(launch, stop, armed?.scene ?? {}, armed?.calls);
  };
  if (boundary) {
    if (treeOwner)
      throw new ProviderOwnershipFailure({
        code: "TREE_OWNER_ALREADY_ATTACHED",
      });
    treeOwner = ownTree;
  }
  const owning = boundary;
  const ownsTrees = () => {
    if (!owning)
      throw new ProviderOwnershipFailure({ code: "TREE_BOUNDARY_MISSING" });
  };
  /**
   * 멈춤 신호는 정리의 첫 동기 단계(`atClose`)에 보내고, 정리는 그 호출이 `endMs` 안에 돌아오기를 확인한다.
   * 돌아온 것은 프로그램의 끝을 증명하지 않는다: 제품은 끝을 확인하지 못해도(`broken`) 정상으로 돌아오고 그 사실을 돌려주는 값이 없다.
   */
  const ownCall = <R>(
    signal: AbortSignal,
    start: (signal: AbortSignal) => Promise<R>,
    endMs: number,
    cap: number = stageTierMs.step
  ) =>
    face.call(
      (stop) => start(AbortSignal.any([signal, stop])),
      endMs,
      cap,
      "provider run"
    );
  /** 같은 연결을 다시 맡겨도 호출이 두 번 등록되지 않게(두 번 기다리고 두 번 실패를 알리지 않게) 맡긴 것을 기억한다. */
  const ownedAdapters = new WeakMap<RuntimeAdapter, OwnedAdapter>();
  const ownedLists = new WeakMap<
    (signal: AbortSignal) => Promise<unknown>,
    (signal: AbortSignal) => Acquiring<unknown>
  >();
  const ownPrecompact =
    (
      precompact: NonNullable<RuntimeAdapter["precompact"]>,
      precompactMs: number
    ): NonNullable<OwnedAdapter["precompact"]> =>
    (request, signal) =>
      ownCall(signal, (joined) => precompact(request, joined), precompactMs);
  /** 멈춤 신호가 없어 정리는 그 끝만 확인한다. */
  const ownSteer =
    (
      steer: NonNullable<RuntimeAdapter["steer"]>,
      steerMs: number
    ): NonNullable<OwnedAdapter["steer"]> =>
    (message) =>
      face.steer(() => steer(message), steerMs);
  const ownAdapter = (
    adapter: RuntimeAdapter,
    limits: CallLimits
  ): OwnedAdapter => {
    const known = ownedAdapters.get(adapter);
    if (known) return known;
    // 감싸는 호출은 받은 adapter에서 빼고 다시 단다: 펼친 값에 남은 제품 호출이 맡지 않은 채 새지 않는다.
    const {
      execute: _execute,
      checkReadiness: _ready,
      precompact,
      steer,
      ...rest
    } = adapter;
    const ownedAdapter: OwnedAdapter = {
      ...rest,
      execute: (request, control) => {
        // 제품이 낸 계획만 따른다: 그 계획이 받아 둔 입력으로 돌고, 다음 시도가 있을 수 있으면 두 시도를 차례로 센다.
        const plan = callPlanOf(adapter, request);
        if (!plan)
          return ownCall(
            control.signal,
            (signal) => adapter.execute(request, { ...control, signal }),
            limits.execute
          );
        const usersMs = limits.executeUsers;
        if (
          plan.followUp === "possible" ||
          usersMs === undefined ||
          !face.stagedCall
        )
          return ownCall(
            control.signal,
            (signal) => plan.run({ ...control, signal }),
            plan.followUp === "possible" ? 2 * limits.execute : limits.execute
          );
        return face.stagedCall(
          (stop, handOver) => {
            const joined = {
              ...control,
              signal: AbortSignal.any([control.signal, stop]),
            };
            const running = plan.run(joined);
            // 제품이 쓰는 쪽을 달지 않았으면 넘기지 않는다: 정리는 호출 전체의 끝을 쓰는 쪽의 상한 안에 기다린다.
            const ended = callUsersEnded(joined);
            if (ended) handOver(ended);
            return running;
          },
          { endMs: limits.execute, usersMs },
          "provider run"
        );
      },
      // 준비 확인만 실제 기동을 기다린다.
      checkReadiness: (signal) =>
        ownCall(
          signal,
          (joined) => adapter.checkReadiness(joined),
          limits.checkReadiness,
          stageTierMs.boot
        ),
      ...(precompact && {
        precompact: ownPrecompact(precompact, limitOf(limits, "precompact")),
      }),
      ...(steer && { steer: ownSteer(steer, limitOf(limits, "steer")) }),
    };
    ownedAdapters.set(ownedAdapter, ownedAdapter);
    return ownedAdapter;
  };
  const ownList = (
    listModels: (signal: AbortSignal) => Promise<unknown>,
    listModelsMs: number
  ) => {
    const known = ownedLists.get(listModels);
    if (known) return known;
    const ownedList = (signal: AbortSignal) =>
      ownCall(signal, (joined) => listModels(joined), listModelsMs);
    ownedLists.set(ownedList, ownedList);
    return ownedList;
  };
  /** 몸은 어느 연결이든 같은 일을 하므로 형 매개변수 없이 쓰고, 이 선언이 부른 쪽에 그 연결의 형을 돌려준다. */
  function ownProvider<T extends Provider>(
    provider: T,
    limits: CallLimits
  ): OwnedProvider<T>;
  function ownProvider(
    provider: Provider,
    limits: CallLimits
  ): {
    adapter: OwnedAdapter;
    listModels?: (signal: AbortSignal) => Acquiring<unknown>;
  } {
    const { adapter, listModels, ...rest } = provider;
    return {
      ...rest,
      adapter: ownAdapter(adapter, limits),
      ...(listModels && {
        listModels: ownList(listModels, limitOf(limits, "listModels")),
      }),
    };
  }
  /**
   * 정리는 입력을 닫고, 끄기 유예가 가짜 시계(`clock`) 위면 그 타이머까지 시계를 옮긴 뒤 `done`을 `endMs` 안에서 기다린다.
   * `done`의 이행은 프로그램의 끝을 증명하지 않으므로(제품은 끝을 확인하지 못해도 `broken: true`로 이행) `broken`이면 정리 실패로 드러내 폴더를 남긴다.
   * 일부러 `broken`으로 끝나는 실행 시도는 `ownBrokenRun`으로 얻는다.
   */
  const ending = (
    run: { end: () => void },
    clock?: {
      untilNext: () => number | undefined;
      advance: (ms: number) => void;
    }
  ) => {
    run.end();
    if (clock) {
      const stop = clock.untilNext();
      if (stop !== undefined) clock.advance(stop);
    }
  };
  const unbroken = <R extends { broken: boolean }>(result: R) => {
    if (result.broken)
      throw new ProviderOwnershipFailure({ code: "RUN_BROKEN" });
    return result;
  };
  const ownRun = <
    T extends { end: () => void; done: Promise<{ broken: boolean }> },
  >(
    start: () => T,
    endMs: number,
    clock?: {
      untilNext: () => number | undefined;
      advance: (ms: number) => void;
    }
  ): T =>
    face.held(
      start,
      async (run, wait) => {
        ending(run, clock);
        unbroken(
          await wait(run.done, "PROVIDER_RUN_DONE", "the run attempt to end")
        );
      },
      "run attempt",
      endMs
    );
  /**
   * 실행 시도를 얻는 일과 그 끝을 한 등록으로 맡긴다: 정리는 그 실행 시도가 설비를 더 쓰지 않게 된 뒤(`usersMs`) 다른 것을 놓고,
   * 전체의 끝(`endMs`)은 그 곁에서 확인한다. 본문은 `finished`를 소유자의 `within`으로 기다린다.
   */
  const ownRunInStages = <
    T extends { end: () => void; done: Promise<{ broken: boolean }> },
  >(
    start: () => T,
    { endMs, usersMs, usersOf = usersEnded }: StagedRunLimits<T>,
    clock?: {
      untilNext: () => number | undefined;
      advance: (ms: number) => void;
    }
  ) => {
    if (!face.stagedCall)
      throw new TypeError("only a tiered owner owns a run attempt in stages");
    let run!: T;
    const finished = face.stagedCall(
      (stop, handOver) => {
        run = start();
        stop.addEventListener("abort", () => ending(run, clock), {
          once: true,
        });
        handOver(usersOf(run));
        return run.done.then(unbroken);
      },
      { endMs, usersMs },
      "run attempt"
    );
    return { run, finished };
  };
  /**
   * 제어 객체가 없는 제품 호출(격리 확인 등)을 단계로 맡긴다: 정리는 호출이 돌려준 Promise에 단 쓰는 쪽의 끝 뒤에 다른 것을 놓는다.
   * 달지 않은 호출은 넘기지 않아, 정리는 호출 전체의 끝을 쓰는 쪽의 상한(`usersMs`) 안에 기다린다.
   */
  const ownCallInStages = <R>(
    signal: AbortSignal,
    start: (signal: AbortSignal) => Promise<R>,
    limits: { endMs: number; usersMs: number }
  ) => {
    if (!face.stagedCall)
      throw new TypeError("only a tiered owner owns a call in stages");
    return face.stagedCall(
      (stop, handOver) => {
        const running = start(AbortSignal.any([signal, stop]));
        const ended = usersEndedOf(running);
        if (ended) handOver(ended);
        return running;
      },
      limits,
      "provider run"
    );
  };
  /** `done`은 끝의 증거가 아니므로 판정하지 않고, 트리의 끝은 경계 대역이 맡은 실제 끄기가 확인한다(`treeScene`). 대역이 없는 파일에서는 던진다. */
  const ownBrokenRun = <
    T extends { end: () => void; done: Promise<{ broken: boolean }> },
  >(
    start: () => T,
    endMs: number
  ): T => {
    ownsTrees();
    return face.held(
      start,
      async (run, wait) => {
        run.end();
        await wait(run.done, "PROVIDER_RUN_DONE", "the run attempt to end");
      },
      "deliberately broken run attempt",
      endMs
    );
  };
  return {
    ownRun,
    ownRunInStages,
    ownBrokenRun,
    /** 판정 시험이 전역 상태 없이 부르도록 내보낸다. */
    ownLaunchedTree,
    /**
     * 무장은 호출 전에 소유자에 맡겨 정리의 첫 동기 단계에서 끝나고, 장면의 판정은 그 뒤에 돈다.
     * 판정은 실패하는 끄기를 넣은 장면에만 맡긴다(제품이 그것을 인수 없이 불렀는지). 그 밖의 장면은 판정할 것이 없어 정리 시간을 쓰지 않는다.
     */
    treeScene<T>(next: TreeScene, call: () => T): T {
      ownsTrees();
      const calls: unknown[][] = [];
      if (next.failProductStop)
        face.own(async () => {
          if (calls.length === 0)
            throw new ProviderOwnershipFailure({ code: "STOP_NOT_CALLED" });
          const withArguments = calls.filter((received) => received.length > 0);
          if (withArguments.length > 0)
            throw new ProviderOwnershipFailure({
              code: "STOP_ARGUMENTS",
              argumentCounts: withArguments.map((received) => received.length),
            });
        }, "tree scene");
      return sceneCalls.run({ scene: next, calls }, call, arming);
    },
    /** 프로바이더 연결 밖의 제품 호출(격리 환경 확인 등)에 쓴다. */
    ownCall,
    ownCallInStages,
    ownProvider,
    /** 시험 파일은 가져온 factory를 이것으로 한 번 묶어 쓰므로, 시험 표나 연결 설정에 값으로 넘긴 factory로 만든 연결도 정리에서 빠지지 않는다. */
    owning<A extends unknown[], T extends Provider>(
      create: (...args: A) => T,
      limits: CallLimits
    ) {
      return (...args: A): OwnedProvider<T> =>
        ownProvider(create(...args), limits);
    },
  };
}
