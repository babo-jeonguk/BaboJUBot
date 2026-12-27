import type { TieredOwner } from "@babojubot/process/test-cleanup";
import type * as sending from "../src/send-request.ts";

// 시험 파일에서: `vi.mock("./send-request.ts", async (original) => (await import("../test/server-double-support.ts")).answeredRequests(await original()))`.

type Answering = { answer: typeof sending.sendRequest; ended: boolean };
/** 끝난 답(`ended`)은 대역이 보지 않는다. */
const latest: { answering?: Answering } = {};

/** 시험이 답하는 동안(`answerRequests`)의 요청만 시험이 답한다. 그 밖의 요청은 진짜로 나간다. */
export function answeredRequests(real: typeof sending) {
  const sendRequest: typeof sending.sendRequest = (path, init) => {
    const { answering } = latest;
    return answering && !answering.ended
      ? answering.answer(path, init)
      : real.sendRequest(path, init);
  };
  return { ...real, sendRequest };
}

/** 이 시험이 끝날 때까지 화면의 요청에 `answer`가 답한다. */
export function answerRequests(
  owner: Pick<TieredOwner, "restore">,
  answer: typeof sending.sendRequest
) {
  const answering: Answering = { answer, ended: false };
  owner.restore(() => {
    answering.ended = true;
  }, "the answers to the requests");
  latest.answering = answering;
}
