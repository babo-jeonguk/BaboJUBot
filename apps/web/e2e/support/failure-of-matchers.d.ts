import type {
  FailureFields,
  FailureKind,
} from "@babojubot/process/test-support";

/** 매처는 실패일 수 있는 값(형을 모르는 값이나 Error)에만 뜻이 있다. 다른 형(화면·locator 등)에 쓰면 그 호출의 형이 `never`다. */
type OnFailure<R, T> = unknown extends T ? R : T extends Error ? R : never;

// `failure-of.ts`가 더하는 매처의 형. Playwright는 매처의 형을 전역 이름공간으로 받는다(문서 "Generic custom matchers").
declare global {
  namespace PlaywrightTest {
    interface Matchers<R, T = unknown> {
      /** 받은 값이 그 class의 실패이고 적은 필드가 정확히 그 값이다. */
      toBeFailureOf<K extends FailureKind>(
        kind: K,
        fields: FailureFields<K>
      ): OnFailure<R, T>;
      /** 받은 실패 나무(자신, 묶음의 `errors`, `cause`)에 그런 노드가 있다. */
      toContainFailureOf<K extends FailureKind>(
        kind: K,
        fields: FailureFields<K>
      ): OnFailure<R, T>;
    }
  }
}
