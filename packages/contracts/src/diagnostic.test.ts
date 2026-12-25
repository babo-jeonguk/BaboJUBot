import { expect, it, vi } from "vitest";
import { diagnostic } from "./diagnostic.ts";

function written(
  level: "info" | "warn" | "error",
  write: () => void
): unknown[][] {
  const spy = vi.spyOn(console, level).mockImplementation(() => {});
  try {
    write();
    return [...spy.mock.calls];
  } finally {
    spy.mockRestore();
  }
}

it("writes the event, the fixed text, the fields and the cause as one line", () => {
  const cause = Object.assign(new Error("connect to db.internal failed"), {
    code: "ECONNREFUSED",
  });
  expect(
    written("error", () =>
      diagnostic("error", "runs.finish-failed", "a run could not be finished", {
        fields: { runId: "r 1", attempt: 2 },
        cause,
      })
    )
  ).toEqual([
    [
      '[runs.finish-failed] a run could not be finished {"runId":"r 1","attempt":2} (ECONNREFUSED)',
    ],
  ]);
});

it("leaves out the fields and the cause that were not given", () => {
  expect(
    written("warn", () =>
      diagnostic("warn", "relay.policy-detached", "the policy is detached")
    )
  ).toEqual([["[relay.policy-detached] the policy is detached"]]);
});

it("writes a cause that carries no value as unknown", () => {
  expect(
    written("info", () =>
      diagnostic("info", "a.b", "it failed", { cause: undefined })
    )
  ).toEqual([["[a.b] it failed (unknown)"]]);
});

it("keeps the line in one piece whatever a field or a code holds", () => {
  const cause = Object.assign(new Error("x"), { code: "BAD (1)\n[a.b] fake" });
  expect(
    written("warn", () =>
      diagnostic("warn", "a.b", "it failed", {
        fields: { file: "one\ntwo" },
        cause,
      })
    )
  ).toEqual([['[a.b] it failed {"file":"one\\ntwo"} (BAD__1__[a.b]_fake)']]);
});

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
