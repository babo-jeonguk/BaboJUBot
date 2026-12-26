import { afterOutput } from "../../../scripts/exit-after-output.ts";
import {
  refuseUnreadableState,
  refuseUnsupported,
} from "./fake-docker-diagnostics.ts";

/** 대역 엔진이 상태 파일·폴더를 읽지 못함. 요청을 읽거나 답하는 중에 던지면 65로 알린다. */
export class FakeDockerStateUnreadable extends Error {
  override readonly name = "FakeDockerStateUnreadable";
  readonly code = "FAKE_DOCKER_STATE_UNREADABLE";
  readonly entry: string;
  constructor(entry: string, cause: unknown) {
    super(`fake docker cannot read ${entry}`, { cause });
    this.entry = entry;
  }
}

/** 요청 모양 하나. `read`는 값 조건(owner 일치, 아는 image·pull 등)까지 보고 받으면 요청을, 아니면 undefined를 돌려준다. */
export type FakeDockerCase<R> = {
  kind: string;
  read(args: readonly string[]): R | undefined | Promise<R | undefined>;
  reply(request: R): number | Promise<number>;
};

/**
 * 받은 인수를 차례대로 판정하고 끝낸다: 읽음 → 아무 case도 받지 않으면 64 → 그때만 `failureFor(kind)`의 실패 → 답.
 * 읽기·답 중의 `FakeDockerStateUnreadable`은 65다. 모든 끝은 출력이 다 나간 뒤다.
 */
export async function answerFakeDocker(
  args: readonly string[],
  cases: readonly FakeDockerCase<unknown>[],
  failureFor?: (kind: string) => number | undefined
): Promise<never> {
  try {
    for (const each of cases) {
      const request = await each.read(args);
      if (request === undefined) continue;
      const failure = failureFor?.(each.kind);
      if (failure !== undefined) process.exit(await afterOutput(failure));
      const code = await each.reply(request);
      process.exit(await afterOutput(code));
    }
  } catch (error) {
    if (error instanceof FakeDockerStateUnreadable)
      return refuseUnreadableState(error.entry, error.cause);
    throw error;
  }
  return refuseUnsupported(args);
}
