// 시험 자원 소유자(`testFolders`)의 획득 입구 형. 값이 없는 형만 둔다: `@babojubot/process/test-cleanup`처럼 다른 실행 환경(Playwright,
// node:test, 화면 패키지의 타입 검사)에서도 불러오는 파일이 소유자를 형으로 받을 때, 소유자 구현(vitest hook, ES2024 API)을 끌어오지 않는다.
import type { Deadline } from "./within-support.ts";

/**
 * 획득한 것을 놓는 방법. 함수는 쓰는 것(프로그램·트리·제품 호출·소켓·서버·DB·handle)을 멈추고 끝을 확인한다. 함수는 소유자가 준
 * 기한(`Deadline`) 하나 안에서 끝나야 하고, 안에서 차례로 기다리는 대기는 저마다 상한을 두지 않고 그 기한을 나눠 쓴다
 * (`deadline.within(대기, 단계)`): 그래야 그 합이 정리의 상한을 넘지 못하고, 시한이 지나면 그때 기다리던 단계가 실패에 남는다.
 * `"remove folder"`는 얻은 값이 폴더 경로(문자열)일 때만 쓸 수 있고(형이 막는다), 정리가 쓰는 것을 모두 놓은 것을 확인한 뒤에만 지운다는 뜻이다. `"ends by itself"`는 놓을 것이 없고 끝나기만
 * 하면 되는 획득(멈춤 신호가 없는 제품 호출 등)이다: 정리는 그 끝을 확인하는 첫 단계에서 기다린다. `{ removeFolders }`는 얻은 값이
 * 담은 폴더들(임시 cluster의 dataDir과 주인 기록 폴더 등)을 `"remove folder"`와 같이 맨 나중에, 모두 확인했을 때만 지운다. 폴더를
 * 함수 놓기로 지우지 않는다: 함수 놓기는 확인하지 못한 것이 있어도 돈다.
 */
export type Release<R> =
  | ((acquired: R, deadline: Deadline) => Promise<unknown>)
  | ([R] extends [string] ? "remove folder" : never)
  | "ends by itself"
  | { removeFolders: (acquired: R) => readonly string[] };

/**
 * 자원 소유자의 획득 입구. 등록이 먼저(동기)이고, 닫혔으면 `start`를 부르지 않고 던진다. `start`가 돌려준 것을 그대로 돌려준다:
 * 동기로 얻는 것(제품이 동기로 받는 트리·프로그램)은 값을, 비동기로 얻는 것은 그 Promise를. 놓기는 얻은 값(이행 값)을 받는다.
 */
export type Acquire = <R>(
  start: () => R,
  release: Release<Awaited<R>>,
  what?: string
) => R;

/**
 * 획득을 상한(`wait.ms`) 안에서 기다리는 입구. 등록·시작은 `Acquire`와 같고, 획득의 끝을 기다려 얻은 값을 돌려준다. 상한이 먼저 끝나면
 * `wait.failure`와 상한으로 거절한다. 그 뒤 획득이 실패하면 그 실패는 부른 쪽이 받지 못했으므로 소유자의 정리가 원인과 함께 알린다
 * (부른 쪽이 이미 받은 획득의 실패는 다시 알리지 않는다). 획득을 상한으로 기다릴 때 `within(acquire(…))`으로 감싸지 않고 이것을 쓴다:
 * 감싸면 상한 뒤의 실패가 아무에게도 닿지 않는다(#286 PR 3b-3b-2 외부 리뷰 5회차 STD-1-R5).
 */
export type AcquireWithin = <R>(
  start: () => Promise<R>,
  release: Release<R>,
  what: string,
  wait: { ms: number; failure: string }
) => Promise<R>;
