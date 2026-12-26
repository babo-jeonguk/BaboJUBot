import { endActed } from "@babojubot/process/fake-end";

/** 대역 엔진이 다루지 않는 요청이다. 제품이 부르는 명령이 달라졌거나 시험이 잘못 불렀다. */
class FakeDockerUnsupported extends Error {
  override readonly name = "FakeDockerUnsupported";
  readonly code = "FAKE_DOCKER_UNSUPPORTED";
  constructor(args: readonly string[]) {
    super(`fake docker does not support ${JSON.stringify(args)}`);
  }
}

/** 대역 엔진이 상태 파일·폴더를 읽지 못함. 없는 상태로 답하지 않고 던진다. */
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
 * 받은 인수를 차례대로 판정하고 끝낸다: 읽음 → 아무 case도 받지 않으면 던짐 → 그때만 `failureFor(kind)`의 실패 → 답.
 * 던진 것은 가짜의 고장이고, 돌려준 코드는 docker가 연기한 끝이다.
 */
export async function answerFakeDocker(
  args: readonly string[],
  cases: readonly FakeDockerCase<unknown>[],
  failureFor?: (kind: string) => number | undefined
): Promise<never> {
  for (const each of cases) {
    const request = await each.read(args);
    if (request === undefined) continue;
    return endActed(failureFor?.(each.kind) ?? (await each.reply(request)));
  }
  throw new FakeDockerUnsupported(args);
}
