import { present } from "@babojubot/contracts/testing";
import { hasErrorCode, type RuntimeAdapter } from "@babojubot/contracts";
// 이 파일을 부르는 경계 대역이 "@babojubot/process"를 갈음하므로 그 입구의 값은 대역이 받은 진짜 모듈에서 읽는다(여기서 읽으면 모듈 읽기가 서로를 기다린다).
import type { LaunchedTree, TreeStopFailure } from "@babojubot/process";
import {
  callArming,
  type TieredArmingOwner,
} from "@babojubot/process/call-arming";
import {
  type Acquiring,
  type StageDeadline,
  type TieredOwner,
  TestResourceMisuse,
  reportAfter,
  treeStopMs,
} from "@babojubot/process/test-cleanup";
import { stageTierMs } from "@babojubot/process/test-support";

declare module "@babojubot/process/test-support" {
  interface StageCodes {
    /** 맡긴 실행 시도가 끝나 `done`을 내기까지. */
    PROVIDER_RUN_DONE: Record<string, never>;
    /** 맡긴 트리를 실제로 끄기까지. */
    PROVIDER_TREE_STOP: Record<string, never>;
  }
}

type StoppableTree = Pick<LaunchedTree, "stop" | "killLeader">;
/** 시험이 번호 없이 대표만 강제로 끝낼 수 있는 트리. */
export type LaunchedLeader = Pick<LaunchedTree, "killLeader">;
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
    TreeStopFailure: typeof TreeStopFailure;
  },
>(real: P) {
  boundary = true;
  const launchTree = (...args: Parameters<P["launchTree"]>) => {
    if (!treeOwner)
      throw new ProviderOwnershipFailure({ code: "NO_TREE_OWNER" });
    return treeOwner(() => real.launchTree(...args), {
      stopMs: reportAfter(treeStopMs),
      TreeStopFailure: real.TreeStopFailure,
    });
  };
  return { ...real, launchTree };
}

/**
 * 정리는 트리마다 실제 끄기 결과를 판정해 성공(트리 전체와 감독 실행기의 끝)만 통과한다. `TREE_LEFT` 답은 실행기가 끝난 뒤에만 오므로 `expectStop`으로 받는다.
 * 그때 확인되는 것은 실행기의 끝뿐이라 남은 프로그램의 끝은 그 장면이 따로 맡은 정리가 확인한다.
 * `failProductStop`은 제품에 실패로 답하는 끄기를 주며, 제품이 그것을 부르지 않았거나 인수를 넘겼으면 장면의 정리가 실패한다.
 */
export type TreeScene = {
  expectStop?: "TREE_LEFT";
  launched?: (tree: LaunchedLeader) => void;
  failProductStop?: "without-stopping" | "after-stopping";
  /** `failProductStop`이 답할 실패. 없으면 트리가 끝나지 않았다는 답이다. */
  stopFailure?: TreeStopFailure;
};

type Provider = {
  adapter: RuntimeAdapter;
  listModels?: (signal: AbortSignal) => Promise<unknown>;
};

type OwnedCall<F> = F extends (...args: infer A) => Promise<infer R>
  ? (...args: A) => Acquiring<R>
  : F;

/** 맡은 호출은 획득이라 제품의 연결로 쓰지 못한다. 제품 코드에는 맡기기 전의 연결을 넘긴다. */
type OwnedAdapter = Omit<
  RuntimeAdapter,
  "execute" | "checkReadiness" | "precompact" | "steer"
> & {
  /**
   * 한 호출이 실행 시도를 두 번 열 수 있으면(이어 갈 세션을 열지 못해 새로 시작하는 연결) 시험이 `attempts: 2`로 적는다: 정리가 두
   * 시도의 끝까지 기다린다. 적지 않으면 한 시도의 상한에서 끝을 확인하지 못한 실패가 된다.
   */
  execute: (
    ...args: [...Parameters<RuntimeAdapter["execute"]>, owned?: { attempts: 2 }]
  ) => ReturnType<OwnedCall<RuntimeAdapter["execute"]>>;
  checkReadiness: OwnedCall<RuntimeAdapter["checkReadiness"]>;
  precompact?: OwnedCall<NonNullable<RuntimeAdapter["precompact"]>>;
  steer?: OwnedCall<NonNullable<RuntimeAdapter["steer"]>>;
};

/** 끝 상한을 준 호출은 그 연결에 있다. 없으면 맡길 때 던진다(`CALL_MISSING`). 상한이 여럿 중 하나면 모두에 있는 호출만 친다. */
type Limited<L extends CallLimits> = {
  [K in LimitedCall]: [L] extends [{ [P in K]: number }] ? K : never;
}[LimitedCall];

export type OwnedProvider<
  T extends Provider,
  L extends CallLimits = CallLimits,
> = {
  [K in keyof T]: K extends "adapter"
    ? OwnedAdapter & {
        [C in Extract<Limited<L>, keyof OwnedAdapter>]-?: NonNullable<
          OwnedAdapter[C]
        >;
      }
    : K extends "listModels"
      ? OwnedCall<T[K]>
      : T[K];
} & {
  [C in Extract<Limited<L>, "listModels">]-?: OwnedCall<NonNullable<T[C]>>;
};

/**
 * 멈춤 신호 뒤 그 호출이 돌아오기까지의 제품 상한(이름 식)이다.
 * 소유자 기본값으로 조용히 줄어들지 않게 기본값이 없으며, 연결에 있는 호출의 상한이 없으면 맡길 때 던진다.
 */
export type CallLimits = {
  execute: number;
  checkReadiness: number;
  precompact?: number;
  listModels?: number;
  /** 끼워 넣기는 멈춤 신호를 받지 않아 스스로 끝나기를 기다린다. */
  steer?: number;
};

type Waiting = <V>(
  promise: Promise<V>,
  code: "PROVIDER_RUN_DONE" | "PROVIDER_TREE_STOP",
  what: string
) => Promise<V>;

/**
 * 프로바이더 호출을 소유자에게 맡기는 길을 이 한 곳에 둔다. `call`은 정리가 멈추고 그 끝을 `endMs` 안에 확인하는 호출(본문 상한 `cap`),
 * `steer`는 신호 없이 스스로 끝나는 호출, `held`는 놓기를 `releaseMs` 안에서 기다리는 손잡이다.
 */
type OwnerFace = {
  call<R>(
    start: (stop: AbortSignal) => Promise<R>,
    endMs: number,
    cap: number,
    what: string
  ): Acquiring<R>;
  steer<R>(start: () => Promise<R>, ms: number): Acquiring<R>;
  held<T extends object & { then?: never }>(
    start: () => T,
    release: (value: T, wait: Waiting) => Promise<unknown>,
    what: string,
    releaseMs: number
  ): T;
  own(step: () => Promise<unknown>, what: string): void;
  restore(undo: () => undefined, what: string): void;
};

function tieredFace(folders: TieredOwner): OwnerFace {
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
        () => start(),
        (value, deadline) => release(value, waiting(deadline)),
        what,
        { releaseCap: releaseMs }
      ),
    own: (step, what) => folders.own(() => step(), what),
    restore: (undo, what) => {
      folders.restore(undo, what);
    },
  };
}

type LimitedCall = "precompact" | "listModels" | "steer";

type ProviderOwnershipDetail =
  | { code: "NO_CALL_LIMIT"; call: LimitedCall }
  | { code: "CALL_MISSING"; call: LimitedCall }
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
    case "CALL_MISSING":
      return `an end limit was given for ${detail.call} but the provider has no ${detail.call}`;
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
 * 호출은 본문 상한 `step`(준비 확인은 `boot`) 안에 기다리고, 정리는 멈춘 뒤 그 끝을 호출 상한 안에 확인한다.
 */
export function providerOwnership(folders: TieredOwner) {
  return ownershipOn(tieredFace(folders), folders);
}

function ownershipOn(face: OwnerFace, arming: TieredArmingOwner) {
  /** 트리 장면은 그 시험이 부른 호출의 문맥에 묶는다. 앞 시험의 획득이 일으킨 늦은 띄우기는 닫힌 회차를 찾아 던지고, 어느 획득 문맥에도 없는 띄우기만 장면 없이 맡는다. */
  const sceneCalls = callArming<{ scene: TreeScene; calls: unknown[][] }>();
  const ownLaunchedTree = <T extends StoppableTree>(
    launch: () => T,
    treeStop: TreeStop,
    { expectStop, launched, failProductStop, stopFailure }: TreeScene,
    calls: unknown[][] = []
  ): T => {
    const tree = face.held(
      launch,
      async (held, wait) => {
        try {
          await wait(
            held.stop(),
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
      treeStop.stopMs
    );
    launched?.(tree);
    if (!failProductStop) return tree;
    return {
      ...tree,
      stop: async (...received: Parameters<T["stop"]>) => {
        calls.push(received);
        if (failProductStop === "after-stopping") await tree.stop(...received);
        if (stopFailure) throw stopFailure;
        // 실제 끄기가 남은 프로그램을 알릴 때와 같은 모양이다(@babojubot/process `supervised.ts`).
        throw new treeStop.TreeStopFailure(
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
    try {
      return ownLaunchedTree(launch, stop, armed?.scene ?? {}, armed?.calls);
    } catch (error) {
      // 제품은 띄우기의 실패를 제 실패로 받아 넘길 수 있다. 시험 소유자가 거절해 띄우지 않은 트리는 정리의 실패로도 남긴다.
      if (error instanceof TestResourceMisuse)
        face.restore(() => {
          throw error;
        }, "a tree refused by its owner");
      throw error;
    }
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
    // 감싸는 호출은 받은 adapter에서 빼고 다시 단다: 펼친 값에 남은 제품 호출이 맡지 않은 채 새지 않는다.
    const {
      execute: _execute,
      checkReadiness: _ready,
      precompact,
      steer,
      ...rest
    } = adapter;
    return {
      ...rest,
      execute: (
        request,
        control,
        { attempts = 1 }: { attempts?: 1 | 2 } = {}
      ) =>
        ownCall(
          control.signal,
          (signal) => adapter.execute(request, { ...control, signal }),
          attempts * limits.execute
        ),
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
  };
  const ownList =
    (
      listModels: (signal: AbortSignal) => Promise<unknown>,
      listModelsMs: number
    ) =>
    (signal: AbortSignal) =>
      ownCall(signal, (joined) => listModels(joined), listModelsMs);
  /** 몸은 어느 연결이든 같은 일을 하므로 형 매개변수 없이 쓰고, 이 선언이 부른 쪽에 그 연결의 형을 돌려준다. */
  function ownProvider<T extends Provider, L extends CallLimits>(
    provider: T,
    limits: L
  ): OwnedProvider<T, L>;
  function ownProvider(provider: Provider, limits: CallLimits): object {
    const { adapter, listModels, ...rest } = provider;
    const { precompact, steer } = adapter;
    for (const { call, given } of [
      { call: "precompact", given: precompact },
      { call: "listModels", given: listModels },
      { call: "steer", given: steer },
    ] as const)
      if (limits[call] !== undefined && given === undefined)
        throw new ProviderOwnershipFailure({ code: "CALL_MISSING", call });
    const owned: {
      adapter: OwnedAdapter;
      listModels?: (signal: AbortSignal) => Acquiring<unknown>;
    } = {
      ...rest,
      adapter: ownAdapter(adapter, limits),
      ...(listModels && {
        listModels: ownList(listModels, limitOf(limits, "listModels")),
      }),
    };
    return owned;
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
   * 실행 시도를 얻는 일과 그 끝을 한 호출로 맡긴다: 정리는 다른 것을 놓기 전에 실행 시도를 끝내고 그 끝을 `endMs` 안에 확인한다.
   * 본문은 `finished`를 소유자의 `within`으로 `cap` 안에 기다린다.
   */
  const ownStoppableRun = <
    R extends { broken: boolean },
    T extends { end: () => void; done: Promise<R> },
  >(
    start: () => T & { done: Promise<R> },
    endMs: number,
    {
      clock,
      cap = stageTierMs.step,
    }: {
      clock?: {
        untilNext: () => number | undefined;
        advance: (ms: number) => void;
      };
      cap?: number;
    } = {}
  ) => {
    let begun: { run: T } | { failure: unknown } | undefined;
    const begin = () => {
      try {
        const run = start();
        begun = { run };
        return run;
      } catch (failure) {
        begun = { failure };
        throw failure;
      }
    };
    const finished = face.call(
      async (stop) => {
        const run = begin();
        stop.addEventListener("abort", () => ending(run, clock), {
          once: true,
        });
        return unbroken(await run.done);
      },
      endMs,
      cap,
      "run attempt"
    );
    const attempt = present(begun, "the run attempt, begun or refused");
    // 시작하지 못한 까닭은 본문이 바로 받는다: 정리가 알리는 `finished`의 거절보다 먼저 보인다.
    if ("failure" in attempt) throw attempt.failure;
    return { run: attempt.run, finished };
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
    ownStoppableRun,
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
    ownProvider,
    /** 시험 파일은 가져온 factory를 이것으로 한 번 묶어 쓰므로, 시험 표나 연결 설정에 값으로 넘긴 factory로 만든 연결도 정리에서 빠지지 않는다. */
    owning<A extends unknown[], T extends Provider, L extends CallLimits>(
      create: (...args: A) => T,
      limits: L
    ) {
      return (...args: A): OwnedProvider<T, L> =>
        ownProvider(create(...args), limits);
    },
  };
}
