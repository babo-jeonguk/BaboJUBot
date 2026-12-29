// `vi.mock("node:fs/promises")` factory가 불러오므로 그 모듈은 형으로만 불러온다: 값으로 불러오면 대역이 만들어지기 전에 자기 자신을 기다려 멈춘다.
import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import type * as fsPromises from "node:fs/promises";
// 같은 까닭으로 실패 묶기는 `/failure` 입구에서 가져오고 `test-cleanup.ts`의 도움을 쓰지 않는다.
import { attemptEach, combinedFailure } from "@babojubot/contracts/failure";

// 대역이 받은 경로를 시험의 폴더와 같은 판정으로 견준다.
export { insideFolder, realPlace } from "./inside-folder-support.ts";

// 경로를 한 번 보고 다시 보는 제품 코드가 그 사이 바뀐 파일을 믿지 않는지 시험한다. 시험 파일의 `vi.mock` factory가 진짜 모듈에 `swapAfter`를 덮는다.
// 대역은 지금 시험이 누구인지 보지 않고 불린 순간(첫 await 전) 경로로 무장을 찾는다: 앞 시험의 늦은 호출은 다음 시험의 무장을 찾지 못한다.

/** 끝난 무장(`ended`)은 대역이 보지 않는다. */
type Arming = { replacement: string; used: boolean; ended: boolean };

const armings = new Map<string, Arming>();

export type SwapOwner = { atClose(end: () => void): void };

/** 같은 경로를 이미 무장했다(앞 무장이 끝나지 않았다). */
export class SwapAlreadyArmed extends Error {
  override readonly name = "SwapAlreadyArmed";
  readonly path: string;
  constructor(path: string) {
    super(`${path} is already armed to swap`);
    this.path = path;
  }
}

/**
 * 같은 경로를 다시 무장하면 던진다: 앞 무장이 남은 채 덮으면 어느 시험의 것인지 모르게 된다.
 * 시험은 `used`로 바꾸기를 시작했는지 본다(제품이 그 경로에 닿지 않았으면 바꾸기 없이 통과하지 않게).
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
  if (armings.get(path)?.ended === false) throw new SwapAlreadyArmed(path);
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

/** 바꾸기가 실패하면 부른 쪽이 결과를 받지 못하므로 대역이 놓는다. 닫을 수 없는 값이면 놓지 못한 것으로 던진다. */
async function release(name: Swappable, result: unknown) {
  if (name !== "open") return;
  if (
    typeof result !== "object" ||
    result === null ||
    !("close" in result) ||
    typeof result.close !== "function"
  )
    throw new TestEvidenceFailure({
      code: "VALUE_MISSING",
      what: "the handle to close after the failed swap",
    });
  await Reflect.apply(result.close, result, []);
}

type Real<N extends Swappable> = Pick<typeof fsPromises, "rename"> &
  Record<N, (...args: never[]) => Promise<unknown>>;

/** 부르면 `double`이 답하는, `real`과 같은 형의 함수. */
const inPlaceOf = <F extends (...args: never[]) => unknown>(
  real: F,
  double: (...args: unknown[]) => unknown
): F =>
  new Proxy(real, {
    apply: (_real, _receiver, args: unknown[]) => double(...args),
  });

/** 바꾸기가 실패하면 진짜 호출이 연 handle을 닫고, 바꾸기의 실패를 첫 원인으로 닫기의 실패를 그 뒤에 묶어 던진다. */
export function swapAfter<N extends Swappable, R extends Real<N>>(
  real: R,
  name: N
): R[N] {
  const call = real[name];
  const swapping = async (...args: unknown[]) => {
    const path = String(args[0]);
    // 무장은 불린 순간 찾는다: 끝난 무장은 보지 않고, 찾은 무장은 그 뒤에 끝나도 이 호출이 쓴다.
    const found = armings.get(path);
    const arming = found && !found.ended ? found : undefined;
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
  return inPlaceOf(call, swapping);
}
