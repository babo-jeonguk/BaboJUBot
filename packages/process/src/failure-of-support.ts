import { expect } from "vitest";
import {
  failureShape,
  isFailureOf,
  type FailureFields,
  type FailureKind,
} from "./failure-match-support.ts";

expect.extend({
  failureOf(received: unknown, kind: FailureKind, fields: object) {
    const pass = isFailureOf(received, kind, fields, (actual, expected) =>
      this.equals(actual, expected, this.customTesters)
    );
    return {
      pass,
      message: () =>
        `expected ${this.utils.printReceived(failureShape(received))}${pass ? " not" : ""} to be a ${kind.name} with ${this.utils.printExpected(fields)}`,
    };
  },
});

declare module "vitest" {
  interface AsymmetricMatchersContaining {
    failureOf<K extends FailureKind>(
      kind: K,
      fields: FailureFields<K>
    ): unknown;
  }
}

/**
 * 실패가 그 class(`kind`)의 것이고 `fields`의 필드를 그 값으로 담는지 보는 비교 값. 적은 필드만 보고, 필드 값은 vitest의 비대칭 비교
 * 규칙대로 정확히 비교한다(`toMatchObject` 안에서도 부분 비교가 아니다).
 */
export const failureOf = <K extends FailureKind>(
  kind: K,
  fields: FailureFields<K> = {}
) => expect.failureOf(kind, fields);

/** 받은 값이 바로 그 값(같은 객체)인지 보는 비교 값. vitest의 오류 같음 비교는 이름·글·원인만 봐, 같은 글의 다른 오류도 통과한다. */
export const sameAs = (expected: unknown): unknown =>
  expect.toSatisfy((received: unknown) => received === expected);
