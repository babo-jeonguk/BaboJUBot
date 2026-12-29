// 소유자가 내주는 표 둘. 안에 든 Promise는 소유자의 구현만 꺼내고, 시험은 소유자의 기다림에 표를 넘긴다.

/** 비동기 획득의 표. 다른 소유자의 `observe`도 그 끝을 본다. */
export class Ticket<T> {
  readonly #started: Promise<T>;
  constructor(started: Promise<T>) {
    this.#started = started;
    Object.freeze(this);
  }
  /** 형을 우회해 온 값은 표가 아닐 수 있다. */
  static startedOf<T>(ticket: Ticket<T>): Promise<T> | undefined {
    return #started in ticket ? ticket.#started : undefined;
  }
  static of(value: object): Ticket<unknown> | undefined {
    return #started in value ? value : undefined;
  }
}

/** `taken`: 기다림이 본문에 넘긴 실패를 받는다. 그 실패가 도착의 거절이면 정리는 다시 알리지 않는다. */
export type Observing<T> = {
  arrived: Promise<T>;
  /** 부른 쪽이 이름을 준 도착(promise 관찰)의 이름. 그 도착을 기다린 단계의 시한 실패가 `waiting`에 싣는다. */
  what?: string;
  detach?: () => void;
  taken?: (failure: unknown) => void;
};

/** 관찰의 표. */
export class ObservationTicket<T> {
  readonly #observing: Observing<T>;
  constructor(observing: Observing<T>) {
    this.#observing = observing;
    Object.freeze(this);
  }
  /** 형을 우회해 온 값은 표가 아닐 수 있다. */
  static read<T>(ticket: ObservationTicket<T>): Observing<T> | undefined {
    return #observing in ticket ? ticket.#observing : undefined;
  }
  static of(value: object): ObservationTicket<unknown> | undefined {
    return #observing in value ? value : undefined;
  }
}
