// 타입이 요구하지만 시험이 실제 값을 넣지 않는 자리의 대역(docs/agents/CODING_STANDARDS.md#test-data).

/**
 * `real`을 그대로 쓰되 `members`만 갈음한 대역. `real`은 바뀌지 않아, 이 대역을 받지 않은 쪽은 갈음한 것을 보지 못한다.
 * 갈음한 것이 진짜를 부르려면 `real`에서 부른다.
 */
export const replacing = <T extends object>(real: T, members: Partial<T>): T =>
  new Proxy(real, {
    get: (target, key): unknown =>
      Object.hasOwn(members, key)
        ? Reflect.get(members, key)
        : Reflect.get(target, key, target),
  });
