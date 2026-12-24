// 값이 없는 형만 둔다: 소유자를 형으로만 받는 획득 도움이 소유자 구현을 끌어오지 않는다.
import type { StageDeadline } from "./within-support.ts";

/** `Acquiring`의 표시. 형에만 있는 기호라 값으로 만들 수 없다: 소유자(어느 소유자든)의 `acquire`가 돌려준 표만 이 형을 가진다. */
declare const acquiring: unique symbol;

/**
 * 비동기 획득의 표. Promise가 아니라서 소유자의 기다림(`within`·`rejection`·`observe`)만 그 끝을 본다. 형은 어느 소유자의 획득인지
 * 가르지 않는다: 다른 소유자의 획득은 실행 중에 그 소유자가 거절한다.
 */
export type Acquiring<T> = { readonly [acquiring]: T };

/** 시작이 돌려준 값의 형대로 획득이 주는 것: 소유자가 Promise로 등록하는 값(부를 수 있는 `then`을 가진 값)은 표로, 나머지는 그대로다. */
export type Acquired<R> = R extends { then: (...args: never[]) => unknown }
  ? Acquiring<Awaited<R>>
  : R;

/**
 * 획득한 것의 놓기. 폴더는 함수 놓기로 지우지 않는다: 함수 놓기는 확인하지 못한 것이 있어도 돈다.
 * `{ whenEnded }`끼리는 서로 기대지 않는다: 앞 단계에 기대는 일은 함수 놓기로 앞에서 확인한다.
 */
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

/** 소유자가 Promise로 등록하지 않는 값: 형 매개변수로 받은 자원도 받은 형 그대로 돌려준다. */
export type Unthenable =
  | string
  | number
  | bigint
  | boolean
  | symbol
  | null
  | undefined
  | (object & { then?: never });

export type TieredAcquire = {
  <F extends (signal: AbortSignal) => Promise<unknown>>(
    start: F,
    release: StagedRelease<Awaited<ReturnType<F>>>,
    what?: string,
    ...declared: CancelDeclared<F, AcquireDeclared<Awaited<ReturnType<F>>>>
  ): Acquiring<Awaited<ReturnType<F>>>;
  <F extends (signal: AbortSignal) => Unthenable>(
    start: F,
    release: StagedRelease<ReturnType<F>>,
    what?: string,
    ...declared: CancelDeclared<F, AcquireDeclared<ReturnType<F>>>
  ): ReturnType<F>;
  <F extends (signal: AbortSignal) => unknown>(
    start: F,
    release: StagedRelease<Awaited<ReturnType<F>>>,
    what?: string,
    ...declared: CancelDeclared<F, AcquireDeclared<Awaited<ReturnType<F>>>>
  ): Acquired<ReturnType<F>>;
};

declare const observation: unique symbol;

/** 티어 소유자가 만든 관찰(`gate().arrived`, `signal().arrived`, `observe`)만 이 형을 가진다. `wait`만 이것을 받는다. */
export type Observation<T> = { readonly [observation]: T };
