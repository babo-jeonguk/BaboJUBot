import type http from "node:http";
import { finished, type Duplex, type Readable } from "node:stream";
import { RuntimeFailure } from "./runtime-failure.ts";

export type AnswerEnd<By extends string> =
  | { by: "complete" }
  | { by: "refused" }
  | { by: "cancelled" }
  | { by: By | "upstream" | "requester"; error: Error };

type Stage<S, By extends string> = { stream: S; by: By | "upstream" };

export type PassedAnswer<By extends string> = {
  /**
   * `pipe`는 원천의 오류·끊김에 대상을 닫지 않으므로(Node stream 문서 `readable.pipe`) 흐름마다 `finished`로 끝을 받는다.
   * 상류·거르개가 정상으로 끝난 것은 아직 답의 끝이 아니다. 요청자가 끝까지 받았을 때 끝난다.
   */
  pass(stages: readonly [Stage<Readable, By>, ...Stage<Duplex, By>[]]): void;
  /** 리디렉트·로그인 거부·확인할 수 없는 답처럼 상류 답을 넘기지 않을 때 부른다. 요청자 응답은 부른 쪽이 그 뒤에 쓴다. */
  refuse(): void;
  /** 권한 회수·실행 취소·정책 변경·중계 닫기 때 부른다. */
  cancel(): void;
};

/**
 * 답이 시작된 뒤의 목적지 쪽 요청 오류도 버리지 않는다: Node는 그 원인을 요청에 알리고, 답 흐름에는 뒤따르는 끊김(`aborted`)만 남긴다.
 * 머리를 이미 보낸 비정상 끝이면 요청자 연결을 끊어, 받은 조각이 끝난 답으로 보이지 않게 한다.
 */
export function passAnswer<By extends string>(
  request: http.ClientRequest,
  requester: http.ServerResponse,
  ended: (end: AnswerEnd<By>) => void
): PassedAnswer<By> {
  let settled = false;
  let stages: readonly Stage<Readable | Duplex, By>[] = [];
  const settle = (end: AnswerEnd<By>, cutRequester: boolean) => {
    if (settled) return;
    settled = true;
    ended(end);
    request.destroy();
    for (const { stream } of stages) stream.destroy();
    if (cutRequester) requester.destroy();
  };
  const fail = (by: By | "upstream" | "requester", error: Error) =>
    settle({ by, error }, requester.headersSent);
  request.on("error", (error) => fail("upstream", error));
  // 요청하지 않은 101 답처럼 오류도 답도 없이 닫혀도 답 없이 닫힌 같은 끝이다.
  request.once("close", () => {
    if (stages.length === 0)
      fail(
        "upstream",
        new RuntimeFailure(
          "closed_without_answer",
          "the destination closed the request without an answer"
        )
      );
  });
  finished(requester, (error) => {
    if (error) fail("requester", error);
    else settle({ by: "complete" }, false);
  });
  return {
    pass(passed) {
      if (settled) {
        for (const { stream } of passed) stream.destroy();
        return;
      }
      stages = passed;
      for (const { stream, by } of passed)
        finished(stream, (error) => {
          if (error) fail(by, error);
        });
      const [first, ...rest] = passed;
      let flowing: Readable = first.stream;
      for (const { stream } of rest) flowing = flowing.pipe(stream);
      flowing.pipe(requester);
    },
    refuse: () => settle({ by: "refused" }, false),
    cancel: () => settle({ by: "cancelled" }, true),
  };
}
