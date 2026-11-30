// 이 파일은 `vi.mock("node:fs/promises")` 대역의 factory가 불러온다. 그래서 `node:fs/promises`를 형으로만 불러오고, 진짜 모듈은
// factory가 받은 것(`importOriginal()`)을 넘겨받는다. 값으로 불러오면 대역이 만들어지기 전에 자기 자신을 기다려 시험이 불러오는
// 단계에서 멈춘다(`packages/runtime/src/providers/connect-failure-support.ts` 머리 주석과 같은 까닭).
import type * as fsPromises from "node:fs/promises";
// 실패 묶기는 builtin을 값으로 불러오지 않는 입구(`/failure`)에서 가져온다. 같은 까닭으로 `withCleanup`(`test-cleanup.ts`는
// `node:fs/promises`를 값으로 불러옴)을 쓰지 않는다.
import { attemptEach, combinedFailure } from "@babojubot/contracts/failure";

// 경로를 한 번 보고(열기·조회) 다시 보는 제품 코드가 그 사이 바뀐 파일을 앞서 본 것으로 믿지 않는지 시험한다. 시험이 무장한
// 경로에 대역 함수가 처음 닿으면, 그 호출이 끝난 직후 그 경로를 다른 파일(`replacement`)로 바꾼다.
//
// 시험 파일에서: `vi.mock("node:fs/promises", async (importOriginal) => { const real = await importOriginal(); const swapped =
// (await import("@babojubot/process/fs-swap")).swapAfter(real, ["open"]); return { ...real, ...swapped, default: { ...real, ...swapped } }; })`.
// 시험마다 `armSwap(소유자, …)`으로 무장한다. 무장의 끝은 그 시험 자원 소유자(`testFolders`)가 정리의 첫 동기 단계에서 정한다(다른
// hook의 순서에 기대지 않는다).
//
// 무장은 경로마다 객체 하나이고, 바꾸기를 시작했는지(`used`)를 그 객체가 기록한다(옮기기가 실패하면 그 호출이 그 오류로 거절된다). 대역은 지금 시험이 누구인지 보지 않고 불린 경로로
// 무장을 찾는다. 시험은 자기가 만든 임시 폴더의 경로로 무장하므로, 앞 시험의 늦은 호출(시험이 끝난 뒤에 시작한 것 포함)은 다음 시험의
// 무장을 찾지 못하고 진짜와 같이 돈다(#286 PR 3b-3b-2: 대역이 await 뒤에 "지금 시험"의 칸을 다시 찾던 것). 찾기는 불린 순간(첫 await
// 전)에 한다.

/** 경로 하나의 무장. `ended`는 그 시험의 소유자가 무장을 끝냈다는 표시다(끝난 무장은 대역이 보지 않는다). */
type Arming = { replacement: string; used: boolean; ended: boolean };

/** 경로 → 그 경로의 무장. 없으면 대역은 그 경로에서 진짜와 같다. */
const armings = new Map<string, Arming>();

/** 무장의 끝을 맡는 시험 자원 소유자(`testFolders`): 정리의 첫 동기 단계에서 끝을 부른다. */
export type SwapOwner = { atClose(end: () => void): void };

/**
 * `path`에 대역 함수가 처음 닿은 호출이 끝나면 `replacement`를 그 경로로 옮긴다(한 번만). 무장의 끝은 무장하기 전에 `owner`에 맡긴다
 * (닫힌 소유자면 던지고 무장하지 않는다). 끝난 뒤에 그 경로로 오는 호출은 무장을 찾지 못하고 진짜와 같이 돈다. 같은 경로를 다시
 * 무장하면 던진다(앞 무장이 남은 채 덮으면 어느 시험의 것인지 모르게 된다). 돌려준 무장의 `used`로 바꾸기를 시작했는지 시험이 본다
 * (제품이 그 경로에 닿지 않았으면 바꾸기 없이 통과하지 않게). 옮기기가 실패하면 그 호출이 그 오류로 거절된다.
 */
export function armSwap(
  owner: SwapOwner,
  {
    path,
    replacement,
  }: {
    path: string;
    replacement: string;
  }
): { readonly used: boolean } {
  if (armings.get(path)?.ended === false)
    throw new Error(`${path} is already armed to swap`);
  // 끝난 무장은 표에서 뺀다. 끝(소유자의 콜백)은 모듈 칸을 만지지 않으므로(lint `tests/hoisted-state-at-call`) 무장할 때 뺀다: 표에는 끝나지
  // 않은 무장과 마지막 무장 뒤에 끝난 것만 남는다. 끝난 무장은 대역이 보지 않으므로 빼는 때가 결과를 바꾸지 않는다.
  for (const [armed, left] of armings.entries())
    if (left.ended) armings.delete(armed);
  const arming = { replacement, used: false, ended: false };
  owner.atClose(() => {
    arming.ended = true;
  });
  armings.set(path, arming);
  return arming;
}

type Swappable = "open" | "lstat" | "stat" | "readFile" | "access";

/**
 * 진짜 호출이 돌려준 자원을 놓는다. 바꾸기가 실패하면 부른 쪽이 결과를 받지 못하므로 대역이 놓는다. 자원을 돌려주는 것은 `open`(handle)
 * 하나다. `open`이 닫을 수 없는 값을 돌려주면 놓지 못한 것으로 던진다(남긴 것을 조용히 넘기지 않는다).
 */
async function release(name: Swappable, result: unknown) {
  if (name !== "open") return;
  if (
    typeof result !== "object" ||
    result === null ||
    !("close" in result) ||
    typeof result.close !== "function"
  )
    throw new Error("open returned no handle to close after the failed swap");
  await result.close();
}

/** 대역이 쓰는 진짜 함수: 감쌀 함수들과 바꾸기의 `rename`. 시험 factory는 진짜 모듈(`importOriginal()`)을 넘긴다. */
type Real<N extends Swappable> = Pick<typeof fsPromises, "rename"> &
  Record<N, (...args: never[]) => Promise<unknown>>;

/**
 * `names`의 함수를 감싼 대역 묶음. 불린 순간 첫 인수의 경로로 무장을 찾는다. 진짜 호출이 이행한 뒤 그 무장을 아직 쓰지 않았으면 쓴
 * 것으로 적고(같은 동기 구간) 바꾸기를 기다린 뒤 진짜 결과를 돌려준다. 거절한 호출은 무장을 쓰지 않는다. 바꾸기가 실패하면 진짜
 * 호출이 연 것(`open`의 handle)을 닫고 바꾸기의 실패를 첫 원인으로, 닫기의 실패를 그 뒤에 묶어 던진다.
 */
export function swapAfter<N extends Swappable, R extends Real<N>>(
  real: R,
  names: readonly N[]
): Pick<R, N> {
  const doubles: Partial<Record<Swappable, unknown>> = {};
  for (const name of names) {
    const call = real[name];
    doubles[name] = async (...args: unknown[]) => {
      const path = String(args[0]);
      // 무장은 불린 순간 찾는다: 끝난 무장은 보지 않고, 찾은 무장은 그 뒤에 끝나도 이 호출이 쓴다.
      const found = armings.get(path);
      const arming = found && !found.ended ? found : undefined;
      // 감싼 진짜 함수를 받은 인수 그대로 부른다(인수의 형은 그 함수의 것이고 대역은 보지 않는다).
      const result: unknown = await Reflect.apply(call, real, args);
      if (arming && !arming.used) {
        arming.used = true;
        try {
          await real.rename(arming.replacement, path);
        } catch (failure) {
          const left = await attemptEach([() => release(name, result)]);
          throw combinedFailure(
            [failure, ...left],
            "the swap failed and what the call opened could not be released"
          );
        }
      }
      return result;
    };
  }
  return doubles as Pick<R, N>;
}
