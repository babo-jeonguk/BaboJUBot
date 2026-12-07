import { hasErrorCode, type RuntimeAdapter } from "@babojubot/contracts";
import type { LaunchedTree } from "@babojubot/process";
import { callArming } from "@babojubot/process/call-arming";
import type { Acquiring, ResourceOwner } from "@babojubot/process/test-cleanup";
import { treeStopMs } from "@babojubot/process/test-support";

/** 경계 대역이 보는 트리의 면: 실제 끄기만 쓴다. */
type StoppableTree = Pick<LaunchedTree, "stop">;
/**
 * 공용 실행 경계 대역이 띄운 트리를 넘기는 곳. 대역을 건 시험 파일에서 `providerOwnership`을 붙인 소유자 하나가 맡는다. 그런 파일에서
 * 둘째 소유자에 붙이면 던진다(어느 폴더 정리가 트리를 맡는지 모르게 되므로, 아는 모양 하나만 받는다). 모듈 상태는 시험 파일마다
 * 따로다(vitest가 파일마다 모듈을 새로 읽는다).
 */
let treeOwner: (<T extends StoppableTree>(launch: () => T) => T) | undefined;
/** 이 시험 파일에 공용 실행 경계 대역(`owningLaunchTree`)이 걸렸는가. */
let boundary = false;

/**
 * 공용 실행(`launchTree`)의 경계 대역. 시험 파일에서
 * `vi.mock("@babojubot/process", async (original) => (await import("./test-folders.ts")).owningLaunchTree(await original()))`로
 * 건다(연결 실패 대역 `connect-failure-support.ts`와 같은 쓰임). 트리마다 그 파일의 트리 주인(`providerOwnership`을 붙인 소유자)에 먼저 등록한 뒤 띄우고,
 * 정리가 그 실제 끄기를 판정한다(`treeScene`). 맡을 소유자가 없거나 그 정리가 이미 시작됐으면 띄우지 않고 던진다.
 */
export function owningLaunchTree<
  P extends { launchTree: (...args: never[]) => StoppableTree },
>(real: P): P {
  boundary = true;
  const launchTree = ((...args: Parameters<P["launchTree"]>) => {
    if (!treeOwner)
      throw new Error(
        "no test folder owns the trees launched in this file; attach providerOwnership(owner) before launching"
      );
    return treeOwner(() => real.launchTree(...args));
  }) as P["launchTree"];
  return { ...real, launchTree };
}

/**
 * 이 시험에서 띄우는 트리의 장면. 정리는 각 트리의 실제 끄기 결과를 판정한다: 성공(트리 전체와 감독 실행기의 끝)만 통과하고, 그 밖의
 * 실패(`SUPERVISOR_NOT_ENDED` 등)는 정리 실패다.
 * - `expectStop: "TREE_LEFT"`: 실행기가 남은 프로그램이 있다고 답하는 장면. 그 답은 실행기가 끝난 뒤에만 오므로(실제 끄기는 실행기가
 *   끝난 것을 확인하거나 강제로 끝낸 뒤에 답을 판정한다) 이 코드 하나는 받는다. 그때 확인되는 것은 실행기의 끝뿐이고, 남은 프로그램의
 *   끝은 그 장면이 따로 맡은 정리가 확인해야 한다.
 * - `failProductStop`: 제품에는 실패로 답하는 끄기를 돌려준다(실제 트리는 바꾸지 않는다). `"without-stopping"`은 아무것도 끄지 않고,
 *   `"after-stopping"`은 실제로 끈 뒤 실패로 답한다. 장면의 정리는 제품이 그 끄기를 부르지 않았거나 인수를 넘겼으면 실패한다.
 */
type TreeScene = {
  expectStop?: "TREE_LEFT";
  failProductStop?: "without-stopping" | "after-stopping";
};

/** 시험이 만든 프로바이더 연결. 멈춤 신호를 받는 호출(실행·준비 확인·압축·모델 목록)을 정리가 맡는다. */
type Provider = {
  adapter: RuntimeAdapter;
  listModels?: (signal: AbortSignal) => Promise<unknown>;
};

/** 정리가 맡은 호출의 형: 같은 인수를 받고, 결과 대신 소유자의 획득(`Acquiring`, 결과 Promise의 하위형)을 돌려준다. */
type OwnedCall<F> = F extends (...args: infer A) => Promise<infer R>
  ? (...args: A) => Acquiring<R>
  : F;

/**
 * 정리가 호출을 맡은 adapter. 멈춤 신호를 받는 호출은 소유자의 획득을 돌려준다: 시험은 기대한 거절을 소유자의 `rejection`으로 받고,
 * 획득은 제품 형의 하위형이라 제품 코드에 그대로 넘긴다.
 */
type OwnedAdapter = Omit<
  RuntimeAdapter,
  "execute" | "checkReadiness" | "precompact" | "steer"
> & {
  execute: OwnedCall<RuntimeAdapter["execute"]>;
  checkReadiness: OwnedCall<RuntimeAdapter["checkReadiness"]>;
  precompact?: OwnedCall<NonNullable<RuntimeAdapter["precompact"]>>;
  steer?: OwnedCall<NonNullable<RuntimeAdapter["steer"]>>;
};

/** 정리에 맡긴 프로바이더 연결(`ownProvider`): 받은 연결과 같되 adapter와 모델 목록 조회가 소유자의 획득을 돌려준다. */
export type OwnedProvider<T extends Provider> = {
  [K in keyof T]: K extends "adapter"
    ? OwnedAdapter
    : K extends "listModels"
      ? OwnedCall<T[K]>
      : T[K];
};

/**
 * 프로바이더 연결의 호출마다 정리가 그 끝을 확인하는 시한: 멈춤 신호를 받은 뒤 그 호출이 돌아오기까지의 제품 상한(이름 식). 기본값이
 * 없다: 소유자 기본값(`defaultStopTimeoutMs`)으로 조용히 줄어들지 않게, 맡기는 쪽이 그 연결의 호출마다 이름 있는 상한을 준다. 연결에
 * 없는 호출(압축·모델 목록)은 주지 않는다. 연결에 있는데 상한이 없으면 맡길 때 던진다.
 */
export type CallLimits = {
  execute: number;
  checkReadiness: number;
  precompact?: number;
  listModels?: number;
  /** 끼워 넣기(`steer`)가 돌아오기까지의 상한. 끼워 넣기는 멈춤 신호를 받지 않아 스스로 끝나기를 기다린다. */
  steer?: number;
};

/** 프로바이더 입구가 맡기는 소유자의 면(`@babojubot/process/testing`의 `testFolders`·`drivenTestFolders`, `withOwner`가 연 소유자). */
type ProviderOwner = Pick<ResourceOwner, "acquire" | "own" | "atClose">;

/** 연결에 있는 호출의 끝 상한. 없으면 던진다(기본값으로 줄어들지 않게). */
function limitOf(
  limits: CallLimits,
  call: "precompact" | "listModels" | "steer"
) {
  const ms = limits[call];
  if (ms === undefined)
    throw new TypeError(
      `the provider has ${call} but no end limit was given for it (CallLimits.${call})`
    );
  return ms;
}

/**
 * 시험 자원의 소유자(어느 어댑터가 만든 것이든)에 프로바이더 연결 맡기기를 붙인다. 소유자의 정리는 맡긴 것을 늦게 맡긴 것부터 멈추고
 * 끝나기를 기다린 뒤에만 폴더를 지운다. `ownProvider`·`owning`으로 맡긴 실행 시도·준비 확인·압축·모델 목록 조회도 같은 차례에 든다.
 * 공용 실행 경계 대역(`owningLaunchTree`)을 건 파일에서는 처음 부른 소유자가 그 파일의 트리를 맡고, 둘째 소유자로 부르면 던진다.
 */
export function providerOwnership(folders: ProviderOwner) {
  /**
   * 트리 장면은 그 시험이 부른 호출의 문맥에 묶는다(`treeScene`): 그 호출 안에서 띄운 트리만 그 장면으로 맡고, 장면이 실패로 답하게 한
   * 끄기의 인수를 그 무장의 `calls`에 남긴다. 앞 시험의 획득이 일으킨 늦은 띄우기는 그 닫힌 회차를 찾아 띄우지 않고 던지고, 어느 획득
   * 문맥에도 없는 띄우기만 장면 없이 맡는다.
   */
  const sceneCalls = callArming<{ scene: TreeScene; calls: unknown[][] }>();
  /**
   * 공용 실행 경계 대역이 띄우는 트리. 소유자에 등록한 뒤 `launch`로 띄우고(닫힌 소유자는 띄우지 않고 던진다), 정리는 그 실제 끄기를
   * 장면(`scene`)으로 판정한다.
   */
  const ownLaunchedTree = <T extends StoppableTree>(
    launch: () => T,
    { expectStop, failProductStop }: TreeScene,
    calls: unknown[][] = []
  ): T => {
    const tree = folders.acquire(
      launch,
      async (launched) => {
        try {
          await launched.stop();
        } catch (error) {
          // 오류의 `code`만 본다. 코드 없이 이름만 같은 오류는 장면이 선언한 답이 아니다.
          if (expectStop !== undefined && hasErrorCode(expectStop)(error))
            return;
          throw error;
        }
      },
      "a launched tree, by its real stop",
      // 놓기는 제품의 트리 끄기 하나(`launched.stop()`, 상한 `treeStopMs`)를 기다린다.
      { releaseMs: treeStopMs }
    );
    if (!failProductStop) return tree;
    return {
      ...tree,
      stop: async (...received: Parameters<T["stop"]>) => {
        calls.push(received);
        if (failProductStop === "after-stopping") await tree.stop(...received);
        // 실제 끄기가 남은 프로그램을 알릴 때와 같은 코드(`TREE_LEFT`, @babojubot/process `supervised.ts`)다.
        throw Object.assign(
          new Error(
            "programs of this tree did not end (left: 1 (the tree did not end))"
          ),
          { code: "TREE_LEFT" }
        );
      },
    };
  };
  const ownTree = <T extends StoppableTree>(launch: () => T): T => {
    const armed = sceneCalls.current();
    return ownLaunchedTree(launch, armed?.scene ?? {}, armed?.calls);
  };
  // 경계 대역을 건 파일(대역은 시험 파일이 공용 실행을 처음 가져올 때 걸린다)에서만 트리를 맡는다. 그런 파일의 둘째 소유자는 던진다.
  if (boundary) {
    if (treeOwner)
      throw new Error(
        "a test file with the launchTree boundary double attaches providerOwnership to one owner; a second one would leave it unclear which cleanup owns the trees"
      );
    treeOwner = ownTree;
  }
  // 트리를 맡는지는 만들 때 정해진다: 경계 대역을 건 파일의 정리는 위에서 자신을 걸고, 그 뒤 다른 정리가 걸려 하면 던진다.
  const owning = boundary;
  /** 이 폴더 정리가 공용 실행 경계 대역의 트리를 맡는가. 아니면 트리 장면과 `ownBrokenRun`은 던진다. */
  const ownsTrees = () => {
    if (!owning)
      throw new Error(
        "this owner does not own launched trees: the file needs the launchTree boundary double (owningLaunchTree) and one providerOwnership(owner)"
      );
  };
  /**
   * 멈춤 신호를 받는 제품 호출. 그 일(호출이 돌려준 Promise) 자체를 스스로 끝나는 획득으로 얻고(`Acquiring`), 멈춤 신호는 정리의 첫
   * 동기 단계(`atClose`)에 보낸다. 시험이 넘긴 신호도 그대로 듣는다. 소유자에 등록한 뒤에 호출을 시작하고, 정리가 시작돼 닫힌 소유자는
   * 호출을 시작하지 않고 던진다. 정리는 그 호출이 돌아오기를 확인한다(획득의 시한). 시험이 받지 않은 거절은 정리가 원인과 함께 알리고,
   * 거절을 기대하는 시험은 돌려받은 획득을 소유자의 `rejection`으로 받는다. 호출이 돌아온 것은 그 프로그램이 끝났다는 증거가 아니다:
   * 제품 프로바이더는 프로그램의 끝을 확인하지 못해도(실행 시도의 `broken`) 정상으로 돌아오고, 그 사실을 돌려주는 값이 없다. 그래서
   * 이 정리는 끝을 확인하지 않는다. 끝의 확인은 #286 3b-3에서 고정물이 쥔 연결로 더한다. `endMs`는 멈춤 신호 뒤 그 호출이 돌아오기까지의
   * 제품 상한(이름 식)이다: 정리는 그 안에서 돌아오기를 확인한다.
   */
  const ownCall = <R>(
    signal: AbortSignal,
    start: (signal: AbortSignal) => Promise<R>,
    endMs: number
  ) => {
    const stop = new AbortController();
    folders.atClose(() => stop.abort());
    return folders.acquire(
      () => start(AbortSignal.any([signal, stop.signal])),
      "ends by itself",
      "provider run",
      { startMs: endMs }
    );
  };
  /**
   * 시험이 만든 프로바이더 연결. 그 연결로 시작한 실행 시도·준비 확인·압축·모델 목록 조회를 정리가 맡는다.
   * 시험이 결과를 기다리기 전에 단언·시한으로 실패해도, 정리가 멈춤 신호를 보내고 그 호출이 돌아온 뒤에 폴더를 지운다. 정리가 시작된
   * 뒤의 호출은 시작하지 않고 던진다.
   * 호출이 돌아와도 폴더 안의 프로그램이 끝났는지는 확인하지 못한다(위 `ownCall`).
   */
  /**
   * 이미 정리에 맡긴 adapter·모델 목록 조회(맡긴 것 → 그 자신). 같은 연결을 다시 맡겨도 호출이 두 번 등록되지 않는다(두 번 기다리고 두
   * 번 실패를 알리지 않는다).
   */
  const ownedAdapters = new WeakMap<RuntimeAdapter, OwnedAdapter>();
  const ownedLists = new WeakMap<
    (signal: AbortSignal) => Promise<unknown>,
    (signal: AbortSignal) => Acquiring<unknown>
  >();
  /** 압축 호출을 맡는다(`precompactMs`: 멈춤 신호 뒤 돌아오기까지의 상한). */
  const ownPrecompact =
    (
      precompact: NonNullable<RuntimeAdapter["precompact"]>,
      precompactMs: number
    ): NonNullable<OwnedAdapter["precompact"]> =>
    (request, signal) =>
      ownCall(signal, (joined) => precompact(request, joined), precompactMs);
  /** 끼워 넣기를 맡는다(`steerMs`: 돌아오기까지의 상한). 멈춤 신호가 없어 정리는 그 끝만 확인한다. */
  const ownSteer =
    (
      steer: NonNullable<RuntimeAdapter["steer"]>,
      steerMs: number
    ): NonNullable<OwnedAdapter["steer"]> =>
    (message) =>
      folders.acquire(
        () => steer(message),
        "ends by itself",
        "a provider steer",
        {
          startMs: steerMs,
        }
      );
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
      execute: (request, control) =>
        ownCall(
          control.signal,
          (signal) => adapter.execute(request, { ...control, signal }),
          limits.execute
        ),
      checkReadiness: (signal) =>
        ownCall(
          signal,
          (joined) => adapter.checkReadiness(joined),
          limits.checkReadiness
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
  /**
   * 형은 받은 연결의 형에서 정한다(`OwnedProvider`): 몸은 어느 연결이든 같은 일을 하므로 형 매개변수 없이 쓰고, 이 선언이 부른 쪽에
   * 그 연결의 형을 돌려준다.
   */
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
   * 실행 시도(`startProcess`)를 얻는다: 소유자에 등록한 뒤 `start`로 띄우고(닫힌 소유자는 띄우지 않고 던진다) 띄운 실행 시도를
   * 돌려준다. 정리는 입력을 닫아 끝내고(`end`), 끄기 유예가 시험의 가짜 시계(`clock`) 위면 그 타이머까지 시계를 옮긴 뒤, 실행 시도의
   * 끝(`done`)을 정리 상한 안에서 기다린다. 시험이 어디서 실패하든 실행 시도가 끝난 뒤에만 폴더를 지운다.
   * `done`의 이행은 실행 시도가 돌아왔다는 것일 뿐 프로그램이 끝났다는 증거가 아니다: 제품은 트리의 끝을 확인하지 못하거나 정리
   * 단계가 실패해도 `broken: true`로 이행한다. 그래서 `broken`이면 정리 실패로 드러내 폴더를 남긴다(소유자의 원칙). 일부러
   * `broken`으로 끝나는 실행 시도는 여기서 얻지 않고 `ownBrokenRun`으로 얻는다. `endMs`는 입력을 닫은 뒤 그 실행 시도가 끝나기까지의
   * 제품 상한(이름 식: 컨테이너 밖 실행은 `runEndMs`, 컨테이너 실행은 `containerRunEndMs`, test-support.ts)이다.
   */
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
    folders.acquire(
      start,
      async (run) => {
        run.end();
        if (clock) {
          const stop = clock.untilNext();
          if (stop !== undefined) clock.advance(stop);
        }
        if ((await run.done).broken)
          throw new Error(
            "the run attempt ended without confirming that its programs and their cleanup ended (broken); its folder is kept"
          );
      },
      "run attempt",
      { releaseMs: endMs }
    );
  /**
   * 일부러 `broken`으로 끝나는 실행 시도(시작 실패·입력 실패·주입한 끄기 실패·트리 밖 프로그램)를 얻는다(등록한 뒤 `start`로 띄움).
   * `done`은 끝의 증거가 아니므로 판정하지 않는다. 정리는 실행 시도를 끝내고 제품의 일(기록·출력 닫기)이 끝나기를 기다릴 뿐이다.
   * 트리의 끝은 공용 실행 경계 대역이 맡은 실제 끄기가 확인한다(`treeScene`): 성공이면 트리 전체와 감독 실행기의 끝,
   * `expectStop: "TREE_LEFT"` 장면이면 감독 실행기의 끝뿐이고 남은 프로그램은 그 장면이 따로 맡은 정리가 확인한다. 그 대역이 없는
   * 파일에서는 던진다.
   */
  const ownBrokenRun = <
    T extends { end: () => void; done: Promise<{ broken: boolean }> },
  >(
    start: () => T,
    endMs: number
  ): T => {
    ownsTrees();
    return folders.acquire(
      start,
      async (run) => {
        run.end();
        await run.done;
      },
      "deliberately broken run attempt",
      { releaseMs: endMs }
    );
  };
  return {
    ownRun,
    ownBrokenRun,
    /** 공용 실행 경계 대역이 띄우는 트리를 장면과 함께 얻는 입구(대역은 이 시험의 장면으로 부른다). 판정 시험이 전역 상태 없이 부르도록 내보낸다. */
    ownLaunchedTree,
    /**
     * 그 시험이 부른 호출(`call`) 안에서 띄우는 트리의 장면(위 `TreeScene`). 그 호출의 결과를 돌려준다. 무장은 호출 전에 이 소유자에
     * 맡겨 정리의 첫 동기 단계에서 끝나고, 장면의 판정은 맡긴 멈춤으로 그 뒤에 돈다. 실패하는 끄기를 넣은
     * 장면이면 제품이 그것을 불렀고, 인수 없이 불렀는지 본다(받은 인수를 확인하는 결함 주입).
     */
    treeScene<T>(next: TreeScene, call: () => T): T {
      ownsTrees();
      const calls: unknown[][] = [];
      folders.own(async () => {
        if (!next.failProductStop) return;
        if (calls.length === 0)
          throw new Error("the product never called the failing tree stop");
        const withArguments = calls.filter((received) => received.length > 0);
        if (withArguments.length > 0)
          throw new Error(
            `the product called the failing tree stop with arguments: ${JSON.stringify(withArguments)}`
          );
      }, "tree scene");
      return sceneCalls.run({ scene: next, calls }, call, folders);
    },
    /**
     * 멈춤 신호를 받는 제품 호출 하나를 얻는다(위 `ownCall`): 등록한 뒤 `start(신호)`로 시작하고, 정리가 멈춤 신호를 보내 돌아오기를
     * 기다린다. 프로바이더 연결 밖의 제품 호출(격리 환경 확인 등)에 쓴다.
     */
    ownCall,
    /** 시험이 만든 프로바이더 연결을 정리에 맡긴다(위 `ownProvider`). */
    ownProvider,
    /**
     * 프로바이더 factory를 감싼다. 만든 연결은 모두 `ownProvider`로 정리에 맡긴다. 시험 파일은 가져온 factory를 이것으로 한 번
     * 묶어 쓰므로, 시험 표(describe.each·it.each)나 연결 설정에 값으로 넘긴 factory로 만든 연결도 빠지지 않는다.
     */
    owning<A extends unknown[], T extends Provider>(
      create: (...args: A) => T,
      limits: CallLimits
    ) {
      return (...args: A): OwnedProvider<T> =>
        ownProvider(create(...args), limits);
    },
  };
}
