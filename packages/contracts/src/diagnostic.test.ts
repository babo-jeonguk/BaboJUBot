import { expect, it } from "vitest";
import { diagnostic } from "./diagnostic.ts";

// 쓴 줄의 모양은 그 줄을 읽는 도움의 시험(process `diagnostic-watch-support.test.ts`)이 본다.
it("refuses text that holds a value, a free event name and an error as a field", () => {
  const runId: string = "r1";
  const either = Math.random() < 2 ? "one" : "two";
  const refused = () => {
    // @ts-expect-error 값을 끼워 넣은 글은 타입 검사에서 거부된다.
    diagnostic("warn", "a.b", `run ${runId} failed`);
    // @ts-expect-error 글자 그대로가 아닌 글은 타입 검사에서 거부된다.
    diagnostic("warn", "a.b", runId);
    // @ts-expect-error 여러 글 가운데 하나인 값은 타입 검사에서 거부된다.
    diagnostic("warn", "a.b", either);
    // @ts-expect-error 값을 끼워 넣은 사건 이름은 타입 검사에서 거부된다.
    diagnostic("warn", `a.${runId}`, "it failed");
    // @ts-expect-error 여러 이름 가운데 하나인 사건 이름은 타입 검사에서 거부된다.
    diagnostic("warn", either === "one" ? "runs.a" : "runs.b", "it failed");
    // @ts-expect-error 줄바꿈이 든 사건 이름은 타입 검사에서 거부된다.
    diagnostic("warn", "a.b\nc", "it failed");
    // @ts-expect-error 줄바꿈이 든 글은 타입 검사에서 거부된다.
    diagnostic("warn", "a.b", "it failed\nand more");
    // @ts-expect-error 줄을 나누는 다른 글자(CR)도 타입 검사에서 거부된다.
    diagnostic("warn", "a.b", "it failed\rand more");
    // @ts-expect-error 원인의 code처럼 읽히는, 괄호로 끝나는 글은 타입 검사에서 거부된다.
    diagnostic("warn", "a.b", "it failed (EACCES)");
    // @ts-expect-error 필드처럼 읽히는 중괄호가 든 글은 타입 검사에서 거부된다.
    diagnostic("warn", "a.b", "it failed {now}");
    // @ts-expect-error 공백이 든 사건 이름은 타입 검사에서 거부된다.
    diagnostic("warn", "a.b c", "it failed");
    // @ts-expect-error 대괄호가 든 사건 이름은 타입 검사에서 거부된다.
    diagnostic("warn", "a.b]", "it failed");
    // 글 가운데의 괄호는 원인으로 읽히지 않는다.
    diagnostic("warn", "a.b", "it failed (as before) and is kept");
    // @ts-expect-error 묶음이 없는 사건 이름은 타입 검사에서 거부된다.
    diagnostic("warn", "failed", "it failed");
    // @ts-expect-error 오류는 필드가 아니라 원인으로 넘긴다.
    diagnostic("warn", "a.b", "it failed", { fields: { error: new Error() } });
  };
  expect(refused).toBeTypeOf("function");
});
