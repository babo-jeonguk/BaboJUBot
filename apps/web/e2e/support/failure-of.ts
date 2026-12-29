import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { inspect, isDeepStrictEqual } from "node:util";
import { expect as playwrightExpect, type Expect } from "@playwright/test";
import {
  failureNodes,
  failureShape,
  isFailureOf,
  type FailureKind,
} from "@babojubot/process/test-support";

// e2e 시험이 실패를 그 class와 필드로 보는 매처. 판정은 process의 `isFailureOf`이고 필드 값은 정확히 비교한다(`isDeepStrictEqual`).
// 이 매처를 쓰는 spec은 `expect`를 이 파일에서 불러온다.

/** Node가 OS 호출의 실패에 붙이는 `code`·`path`를 필드로 견주려고 `Error`를 그 형으로 본다. */
export const SystemError: abstract new (
  ...args: never[]
) => NodeJS.ErrnoException = Error;

const equals = (actual: unknown, expected: unknown) =>
  isDeepStrictEqual(actual, expected);

/** 매처의 형은 `failure-of-matchers.d.ts`의 `PlaywrightTest.Matchers` 선언이 준다(필드를 class에 맞게 검사한다). */
export const expect: Expect = playwrightExpect.extend({
  toBeFailureOf(received: unknown, kind: FailureKind, fields: object) {
    const pass = isFailureOf(received, kind, fields, equals);
    return {
      pass,
      name: "toBeFailureOf",
      message: () =>
        `${this.utils.matcherHint("toBeFailureOf", undefined, undefined, { isNot: this.isNot, promise: this.promise })}\n\n` +
        `Expected: ${this.isNot ? "not " : ""}a ${kind.name} with ${this.utils.printExpected(fields)}\n` +
        `Received: ${this.utils.printReceived(failureShape(received))}`,
    };
  },
  toContainFailureOf(received: unknown, kind: FailureKind, fields: object) {
    const nodes = failureNodes(received);
    const pass = nodes.some((node) => isFailureOf(node, kind, fields, equals));
    return {
      pass,
      name: "toContainFailureOf",
      message: () =>
        `${this.utils.matcherHint("toContainFailureOf", undefined, undefined, { isNot: this.isNot, promise: this.promise })}\n\n` +
        `Expected: a failure tree ${this.isNot ? "without" : "with"} a ${kind.name} with ${this.utils.printExpected(fields)}\n` +
        `Received nodes:\n${nodes.map((node) => `  ${this.utils.printReceived(failureShape(node))}`).join("\n")}`,
    };
  },
});

type CodedDetail = { code: string };

function hasCode<D extends CodedDetail, C extends D["code"]>(
  detail: D,
  code: C
): detail is Extract<D, { code: C }> {
  return detail.code === code;
}

/**
 * 받은 값이 그 class(`kind`)의 실패이고 `detail.code`가 `code`면 그 `detail`을 그 code의 형으로 돌려준다.
 * 아니면 받은 값의 모양을 보이며 실패한다. 견줄 수 없는 필드를 뺀 나머지를 `toEqual`로 정확히 볼 때 쓴다.
 */
export function detailOf<D extends CodedDetail, C extends D["code"]>(
  received: unknown,
  kind: abstract new (...args: never[]) => Error & { readonly detail: D },
  code: C
): Extract<D, { code: C }> {
  if (received instanceof kind && hasCode(received.detail, code))
    return received.detail;
  throw new TestEvidenceFailure(
    {
      code: "UNEXPECTED_KIND",
      what: "the failure",
      expected: `a ${kind.name} with detail.code ${code}`,
      actual: inspect(failureShape(received), { depth: 4 }),
    },
    { cause: received }
  );
}
