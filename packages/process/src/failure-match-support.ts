// 시험 틀(vitest·Playwright)의 실패 비교가 함께 쓰는 판정이다. 틀과 node 기본 모듈을 불러오지 않고, 값 비교는 틀의 어댑터가 넘긴다.

export type FailureKind = abstract new (...args: never[]) => Error;

/** 글(`name`·`message`·`stack`, 글의 앞부분 `summary`)은 비교하지 않는다. 값은 그 class의 형이라 필드 이름이나 형이 바뀌면 형 검사가 알린다. */
export type FailureFields<K extends FailureKind> = {
  [
    P in Exclude<
      keyof InstanceType<K>,
      "name" | "message" | "stack" | "summary"
    >
  ]?: InstanceType<K>[P];
};

const textFields: readonly PropertyKey[] = [
  "name",
  "message",
  "stack",
  "summary",
];

/** 받은 값이 그 class(`kind`)의 실패이고, 적은 필드마다 자기 필드로 그 값을 담는다(`equals`). 적지 않은 필드는 보지 않는다. */
export function isFailureOf(
  received: unknown,
  kind: FailureKind,
  fields: object,
  equals: (actual: unknown, expected: unknown) => boolean
): boolean {
  return (
    received instanceof kind &&
    Object.entries(fields).every(
      ([key, value]) =>
        Object.hasOwn(received, key) &&
        equals(Reflect.get(received, key), value)
    )
  );
}

/** 비교가 실패했을 때 보일 받은 값의 모양: 실패면 그 class 이름, 글, 글을 뺀 자기 필드, 아니면 그 값. 글은 보이기만 하고 판정(`isFailureOf`)에 쓰지 않는다. */
export function failureShape(received: unknown): unknown {
  if (!(received instanceof Error)) return received;
  return {
    kind: received.constructor.name,
    message: received.message,
    fields: Object.fromEntries(
      Object.getOwnPropertyNames(received)
        .filter((key) => !textFields.includes(key))
        .map((key) => [key, Reflect.get(received, key)])
    ),
  };
}

/** 실패 나무의 노드를 깊이 우선으로: 자신, `AggregateError`면 그 `errors` 각각, 원인(`cause`)이 있으면 그것. */
export function failureNodes(failure: unknown): unknown[] {
  if (!(failure instanceof Error)) return [failure];
  return [
    failure,
    ...(failure instanceof AggregateError
      ? failure.errors.flatMap(failureNodes)
      : []),
    ...(failure.cause === undefined ? [] : failureNodes(failure.cause)),
  ];
}
