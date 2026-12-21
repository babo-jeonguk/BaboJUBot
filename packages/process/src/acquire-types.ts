// 값이 없는 형만 둔다: 소유자를 형으로만 받는 획득 도움이 소유자 구현을 끌어오지 않는다.
import type { Deadline, StageDeadline } from "./within-support.ts";

/**
 * 폴더는 함수 놓기로 지우지 않는다: 함수 놓기는 확인하지 못한 것이 있어도 돈다.
 * `{ whenEnded }`끼리는 서로 기대지 않는다: 앞 단계에 기대는 일은 함수 놓기로 앞에서 확인한다.
 */
export type Release<R> =
  | ((acquired: R, deadline: Deadline) => Promise<unknown>)
  | ([R] extends [string] ? "remove folder" : never)
  | "ends by itself"
  | { removeFolders: (acquired: R) => readonly string[] }
  | { whenEnded: (acquired: R, deadline: Deadline) => Promise<unknown> };

/**
 * `startMs`·`releaseMs`는 그 정상 길의 안쪽 상한 합보다 커야 한다. 정하지 않으면 소유자의 `stopTimeoutMs`다.
 * `failedStart`는 거절을 넘기는 판단이 아니다: 시작이 자기 정리의 실패를 로그로만 남기고 원래 오류로 거절하면 켠 것이 끝났는지 몰라 다른 길로 확인한다.
 */
export type AcquireOptions<R> = {
  startMs?: number;
  releaseMs?: number;
  failedStart?: (
    failure: unknown,
    deadline: Deadline,
    start: { received: boolean }
  ) => Promise<unknown>;
  failedRelease?: (
    failure: unknown,
    acquired: R,
    deadline: Deadline
  ) => Promise<unknown>;
};

/** `Acquiring`의 표시. 형에만 있는 기호라 값으로 만들 수 없다: 소유자(어느 소유자든)의 `acquire`가 돌려준 Promise만 이 형을 가진다. */
declare const acquiring: unique symbol;

/** 형은 어느 소유자의 획득인지 가르지 않는다: 다른 소유자의 획득은 실행 중에 그 소유자가 거절한다. */
export type Acquiring<T> = Promise<T> & { readonly [acquiring]: true };

/** 획득은 그 소유자의 `within`으로 기다린다: 소유자가 획득의 거절을 정리에서 알리는 입구다. */
export type NotAcquiring<T> = Promise<T> & { readonly [acquiring]?: never };

export type Acquire = {
  <V>(
    start: () => Promise<V>,
    release: Release<V>,
    what?: string,
    options?: AcquireOptions<V>
  ): Acquiring<V>;
  <R>(
    start: () => R,
    release: Release<Awaited<R>>,
    what?: string,
    options?: AcquireOptions<Awaited<R>>
  ): R;
};

/** 획득 하나를 그 자체로만 기다린다: 여러 획득은 획득마다 이것으로 기다려 `Promise.race`·`Promise.all`로 묶고, 다른 신호와의 race는 `arrived(…, unless)`로 쓴다. */
export type AcquiredWithin = <T>(
  acquired: Acquiring<T>,
  ms: number,
  failure: string
) => Promise<T>;

/** 획득만 받는다: 도움이 안에서 기다려 돌려준 Promise는 그 기다림 자신의 거절이 갈 곳이 없다. */
export type AcquiredRejection = (
  acquired: Acquiring<unknown>,
  ms: number,
  failure: string
) => Promise<unknown>;

type Arrived = (
  ms: number,
  failure: string,
  unless?: Acquiring<unknown>
) => Promise<void>;

/** 날 도착 Promise는 내주지 않는다: 시험은 `arrived`로 도착을 상한 안에서 확인한 뒤 `open`으로 보낸다. */
export type OwnedGate = {
  wait: (signal: AbortSignal) => Promise<void>;
  open: () => void;
  arrived: Arrived;
};

export type OwnedSignal = {
  fire: () => void;
  arrived: Arrived;
};

/** 티어 소유자의 놓기. 갈래는 `Release`와 같고, 함수 놓기는 단계 code로 기다리는 기한(`StageDeadline`)을 받는다. */
export type StagedRelease<R> =
  | ((acquired: R, deadline: StageDeadline) => Promise<unknown>)
  | ([R] extends [string] ? "remove folder" : never)
  | "ends by itself"
  | { removeFolders: (acquired: R) => readonly string[] }
  | { whenEnded: (acquired: R, deadline: StageDeadline) => Promise<unknown> };

/**
 * 티어 소유자의 획득 선언. `cap`은 끝을 확인하는 상한(기본 `step`), `releaseCap`은 놓기·끝난 뒤 놓기의 상한(기본 `step`),
 * `judgementCap`은 거절된 시작의 판정 상한(기본 `releaseCap`)이다.
 * `cancel`을 선언하면 정리의 첫 단계에서 `start`가 받은 신호를 멈추고 그 끝을 `endMs` 안에 확인한다. `independent` 놓기는 차례를 기다리지 않는다.
 */
export type AcquireDeclared<R> = {
  cap?: number;
  cancel?: { endMs: number };
  releaseCap?: number;
  judgementCap?: number;
  independent?: true;
  failedStart?: (
    failure: unknown,
    deadline: StageDeadline,
    start: { received: boolean }
  ) => Promise<unknown>;
  failedRelease?: (
    failure: unknown,
    acquired: R,
    deadline: StageDeadline
  ) => Promise<unknown>;
};

/**
 * 일이 받는 매개변수가 취소 선언을 정한다: 신호를 받는 일은 `cancel`을 선언해야 그 신호가 정리 때 멈추고, 받지 않는 일에는 멈출 것이 없다.
 */
export type CancelDeclared<
  F extends (signal: AbortSignal) => unknown,
  D extends object,
> =
  Parameters<F> extends []
    ? [declared?: D & { cancel?: never }]
    : [declared: D & { cancel: { endMs: number } }];

export type TieredAcquire = {
  <F extends (signal: AbortSignal) => Promise<unknown>>(
    start: F,
    release: StagedRelease<Awaited<ReturnType<F>>>,
    what?: string,
    ...declared: CancelDeclared<F, AcquireDeclared<Awaited<ReturnType<F>>>>
  ): Acquiring<Awaited<ReturnType<F>>>;
  <F extends (signal: AbortSignal) => unknown>(
    start: F,
    release: StagedRelease<Awaited<ReturnType<F>>>,
    what?: string,
    ...declared: CancelDeclared<F, AcquireDeclared<Awaited<ReturnType<F>>>>
  ): ReturnType<F>;
};

declare const observation: unique symbol;

/** 티어 소유자가 만든 관찰(`gate().arrived`, `signal().arrived`, `observe`)만 이 형을 가진다. `wait`만 이것을 받는다. */
export type Observation<T> = { readonly [observation]: T };
