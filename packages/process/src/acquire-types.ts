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
 * `{ whenEnded }`는 확인 뒤 놓기다: 다른 자원이 쓰는 것(시험 DB 지우기 등)을 놓는 함수로, 폴더 지우기와 같은 조건(정리가 쓰는 것을
 * 모두 놓은 것을 확인했을 때)에서만 늦게 얻은 것부터 폴더 지우기 앞에 돈다. 쓰는 것을 끄지 못했으면 돌지 않고 남긴다(그 실패를 정리가
 * 알린다). 확인 뒤 놓기끼리는 서로 기대지 않는다: 하나가 실패해도 나머지와 폴더 지우기를 하고 실패를 함께 알린다(앞 단계에 기대는 일은
 * 함수 놓기로 앞에서 확인한다). 함수 놓기처럼 기한(`Deadline`) 하나를 받는다. 시험 중간에 끝낼 수 없다(`end`가 거절한다).
 */
export type Release<R> =
  | ((acquired: R, deadline: Deadline) => Promise<unknown>)
  | ([R] extends [string] ? "remove folder" : never)
  | "ends by itself"
  | { removeFolders: (acquired: R) => readonly string[] }
  | { whenEnded: (acquired: R, deadline: Deadline) => Promise<unknown> };

/**
 * 획득 하나의 선택(#270 PR 5b). 소유자 하나가 시작·놓기에 걸리는 시간이 다른 자원을 함께 얻으므로 시한을 획득마다 정한다. 정하지 않으면
 * 소유자의 시한(`stopTimeoutMs`)이다.
 * - `startMs`: 정리가 진행 중인 이 획득의 끝을 확인하는 시한(그리고 `end`가 이 획득을 기다리는 시한). 시작의 정상 길의 안쪽 상한
 *   합보다 커야 한다(고장 길은 이 시한이 끊고 정리가 남기며 보고한다, CODING_STANDARDS 「시간」의 시한 두 종류). 본문이 이 획득을 기다리는 상한은 아니다(그것은 소유자의 `within`).
 * - `releaseMs`: 이 획득의 놓기(함수 놓기, 확인 뒤 놓기)와 판정이 받는 기한. 놓기의 정상 길의 안쪽 상한 합보다 커야 한다(고장 길은 같다).
 * - `failedStart`: 시작이 거절됐을 때 그 시작이 켠 것의 끝을 다른 길로 확인하는 판정. 거절을 넘기는 판단이 아니다(오류 종류로 가르지
 *   않는다): 시작이 실패 뒤 자기 정리의 실패를 로그로만 남기고 원래 오류로 거절하면, 거절만으로는 켠 것이 끝났는지 모른다. 정리는 그
 *   획득들의 놓기를 모두 한 뒤에(그 시작보다 먼저 얻어 같은 것을 쓰던 것도 놓인 뒤) 판정을 기한 안에 돌리고, 판정이 던지거나 기한을 넘기면 정리 실패로 알리고 폴더와 확인 뒤 놓기를 남긴다. 판정이
 *   없는 획득의 거절은 "얻지 못함"(놓을 것 없음)이다. 정리가 확인을 포기한 뒤 거절한 시작은 판정할 수 없어 원인과 함께 늦은 실패로 알린다.
 * - `failedRelease`: 함수 놓기가 거절됐을 때 끝을 다른 길로 확인하는 판정(일부러 주입한 끄기 실패 등). 확인하면 그 놓기는 끝난 것이라
 *   확인 뒤 놓기와 폴더 지우기를 막지 않는다. 본문이 청한 끝(`end`)은 놓기의 실패를 그대로 받는다. 판정이 던지면 두 실패를 함께 알린다.
 * 5a의 실행 획득(`acquireRun`)의 `endConfirmedBy`도 "거절 뒤 끝을 다른 길로 확인"하는 같은 개념이다. 그것만 따로 둔 까닭은 그 실행을
 * 소유자가 닫히며 스스로 취소해, 거절이 본문이 받은 것(닫히기 전)인지 취소로 난 것(닫힌 뒤)인지에 따라 판정을 맡길지가 갈리기 때문이다.
 * 취소하지 않는 시작의 거절은 늘 그 시작 자신의 끝이라 `failedStart` 하나로 판정한다.
 */
export type AcquireOptions<R> = {
  startMs?: number;
  releaseMs?: number;
  failedStart?: (failure: unknown, deadline: Deadline) => Promise<unknown>;
  failedRelease?: (
    failure: unknown,
    acquired: R,
    deadline: Deadline
  ) => Promise<unknown>;
};

/** `Acquiring`의 표시. 형에만 있는 기호라 값으로 만들 수 없다: 소유자(어느 소유자든)의 `acquire`가 돌려준 Promise만 이 형을 가진다. */
declare const acquiring: unique symbol;

/**
 * 소유자의 `acquire`가 돌려준 획득(시작이 돌려준 Promise). 소유자의 상한 있는 기다림(`AcquiredWithin`)은 이 형만 받는다: 획득 입구를
 * 거치지 않은 Promise는 상한 뒤의 실패를 알릴 곳이 없어, 넘기면 형 검사가 막는다. 형은 어느 소유자의 획득인지는 가르지 않는다: 다른
 * 소유자가 얻은 획득은 형 검사를 지나고, 실행 중에 그 소유자가 자기 획득이 아니라고 거절한다.
 */
export type Acquiring<T> = Promise<T> & { readonly [acquiring]: true };

/**
 * 획득이 아닌 Promise. 일반 상한(`within`)이 받는 형이다: 그 상한이 먼저 끝나면 그 뒤 획득의 실패를 소유자가 알지 못해 아무에게도
 * 닿지 않는다(소유자가 받지 않은 획득으로 표시하지 않는다). 획득은 그 소유자의 `within`(`AcquiredWithin`)으로 기다린다(#270 PR 5c-1
 * 외부 리뷰 2회차 STD-1-R2).
 */
export type NotAcquiring<T> = Promise<T> & { readonly [acquiring]?: never };

/**
 * 자원 소유자의 획득 입구. 등록이 먼저(동기)이고, 닫혔으면 `start`를 부르지 않고 던진다. `start`가 돌려준 것을 그대로 돌려준다:
 * 동기로 얻는 것(제품이 동기로 받는 트리·프로그램)은 값을, 비동기로 얻는 것은 그 Promise를. 놓기는 얻은 값(이행 값)을 받는다.
 */
export type Acquire = {
  /** 비동기로 얻는 것: 시작이 돌려준 Promise를 이 소유자의 획득(`Acquiring`)으로 돌려준다. */
  <V>(
    start: () => Promise<V>,
    release: Release<V>,
    what?: string,
    options?: AcquireOptions<V>
  ): Acquiring<V>;
  /** 동기로 얻는 것(과 형으로 Promise인지 알 수 없는 시작): 시작이 돌려준 것을 그대로 돌려준다. */
  <R>(
    start: () => R,
    release: Release<Awaited<R>>,
    what?: string,
    options?: AcquireOptions<Awaited<R>>
  ): R;
};

/**
 * 이 소유자의 `acquire`가 돌려준 획득(`acquired`, 시작이 돌려준 Promise)을 상한(`ms`) 안에서 기다린다. 넘기면 `failure`와 상한으로
 * 거절하고(`within`과 같은 문구), 그 뒤 획득이 실패하면 그 실패는 부른 쪽이 받지 못했으므로 소유자의 정리가 원인과 함께 알린다(부른
 * 쪽이 이미 받은 획득의 실패는 다시 알리지 않는다). 획득을 상한으로 기다릴 때는 `within(acquired, …)`으로 감싸지 않고 이것을 쓴다:
 * 감싸면 상한 뒤의 실패가 아무에게도 닿지 않는다(#286 PR 3b-3b-2 외부 리뷰 5회차 STD-1-R5). 시작부터 기다리든(`within(acquire(…), …)`)
 * 붙잡아 두었다가 나중에 기다리든 같은 입구다. 획득 하나를 그 자체로만 기다린다: 여러 획득은 획득마다 이것으로 기다려 표준 조합
 * (`Promise.race`·`Promise.all`)으로 묶고(race가 받지 않은 획득은 뒤에서 다시 기다린다), 다른 신호와의 race는 `gate`·`signal`의 `arrived(…, unless)`로 쓴다. 다른 Promise를 대신
 * 기다리는 인수를 두면 첫 획득만 표시한 채 다른 획득을 기다릴 수 있어 그 획득의 늦은 실패가 버려졌다(#270 PR 5c-1 외부 리뷰 2회차
 * STD-2-R2). 이 소유자가 얻은 획득이 아니면 거절한다.
 */
export type AcquiredWithin = <T>(
  acquired: Acquiring<T>,
  ms: number,
  failure: string
) => Promise<T>;

/**
 * 도착을 상한(`ms`) 안에서 기다린다. 넘기면 `failure`와 상한으로 거절한다(`within`과 같은 문구). `unless`의 일이 도착보다 먼저 끝나면
 * 그 끝으로 거절한다(`unless`는 그 도착에 닿을 일, 소유자의 획득만 받는다. 실패면 그 오류, 성공이면 `<failure>: the work ended before it arrived`). 상한이 먼저 끝난 뒤의 그 일의 실패는 소유자의
 * 정리가 원인과 함께 알린다(`AcquiredWithin`과 같은 계약).
 */
type Arrived = (
  ms: number,
  failure: string,
  unless?: Acquiring<unknown>
) => Promise<void>;

/**
 * 제품 코드(대역·시나리오의 `hold`)가 기다리는 문. 소유자가 만들고, 만드는 순간 정리의 첫 동기 단계에 열기를 맡긴다: 본문이 실패해 열지
 * 못해도 정리는 그 문에 걸린 일(서버 끄기가 기다리는 일)을 놓기 전에 연다. `wait`는 제품 쪽에 넘기고(닿은 순간 도착을 알림, 받은
 * 신호가 멈추면 그 이유로 거절), 시험은 `arrived`로 도착을 상한 안에서 확인한 뒤 `open`으로 보낸다. 날 도착 Promise는 내주지 않는다.
 */
export type OwnedGate = {
  wait: (signal: AbortSignal) => Promise<void>;
  open: () => void;
  arrived: Arrived;
};

/** 시험이 기다리는 신호(제품 콜백이 `fire`로 알림). 열 것이 없고 도착은 상한 있는 기다림만 내준다. */
export type OwnedSignal = {
  fire: () => void;
  arrived: Arrived;
};
