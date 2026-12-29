import { readFile } from "node:fs";
import { promisify } from "node:util";
import { describe, expect, expectTypeOf, it } from "vitest";
import { z } from "zod";
import {
  answered,
  beforeCall,
  ofKind,
  only,
  present,
  refused,
  ReplyFailure,
  replyOf,
  TestEvidenceFailure,
} from "./testing.ts";

const schema = z.object({
  id: z.string(),
  runs: z.array(z.object({ n: z.number() })),
});
const body = { id: "a", runs: [{ n: 1 }] };

const thrownBy = <E extends Error>(
  kind: new (...args: never[]) => E,
  act: () => unknown
): E => {
  try {
    act();
  } catch (error) {
    if (error instanceof kind) return error;
    throw error;
  }
  throw new TestEvidenceFailure({ code: "EXPECTED_FAILURE", what: kind.name });
};
const failureOf = (read: () => unknown) => thrownBy(ReplyFailure, read);
const evidenceOf = (read: () => unknown) =>
  thrownBy(TestEvidenceFailure, read).detail;

describe("replyOf", () => {
  it("reads JSON", () => {
    expect(replyOf(200, JSON.stringify(body))).toEqual({ status: 200, body });
    expect(replyOf(200, "null")).toEqual({ status: 200, body: null });
  });

  it("refuses an empty body as one that is not JSON", () => {
    expect(failureOf(() => replyOf(200, "")).detail).toEqual({
      code: "NOT_JSON",
      status: 200,
    });
  });

  it("refuses a body that is not JSON with its cause, without quoting it", () => {
    const failure = failureOf(() => replyOf(502, "secret-token page"));
    expect(failure.detail).toEqual({ code: "NOT_JSON", status: 502 });
    expect(failure.cause).toBeInstanceOf(SyntaxError);
    expect(failure.message).not.toContain("secret");
  });
});

describe("answered", () => {
  it("returns what the contract read", () => {
    expect(answered({ status: 201, body }, 201, schema)).toEqual(body);
  });

  it("refuses fields the contract does not describe and values it changes, naming where and not what", () => {
    const failure = failureOf(() =>
      answered(
        {
          status: 200,
          body: {
            id: "a",
            token: "secret-token",
            runs: [{ n: 1 }, { n: 2, note: "secret-note" }],
          },
        },
        200,
        schema
      )
    );
    expect(failure.detail).toEqual({
      code: "NOT_IN_CONTRACT",
      status: 200,
      paths: [["token"], ["runs", "1", "note"]],
    });
    expect(failure.message).not.toContain("secret");
    expect(
      failureOf(() =>
        answered(
          { status: 200, body: { name: " a " } },
          200,
          z.object({ name: z.string().trim(), kind: z.string().default("b") })
        )
      ).detail
    ).toEqual({
      code: "NOT_IN_CONTRACT",
      status: 200,
      paths: [["name"], ["kind"]],
    });
  });

  it.each([
    {
      change: "an empty list read as an empty object",
      sent: [],
      read: () => ({}),
      paths: [[]],
    },
    {
      change: "a list inside read as an object with the same keys",
      sent: { runs: ["a"] },
      read: () => ({ runs: { 0: "a" } }),
      paths: [["runs"]],
    },
    {
      change: "a field added without a value",
      sent: { id: "a" },
      read: () => ({ id: "a", kind: undefined }),
      paths: [[]],
    },
  ])("refuses $change, naming where it was", ({ sent, read, paths }) => {
    expect(
      failureOf(() =>
        answered({ status: 200, body: sent }, 200, z.unknown().transform(read))
      ).detail
    ).toEqual({ code: "NOT_IN_CONTRACT", status: 200, paths });
  });

  it("gives back the fields a loose contract leaves open", () => {
    const open = { id: "a", extra: { n: 1 } };
    expect(
      answered(
        { status: 200, body: open },
        200,
        z.looseObject({ id: z.string() })
      )
    ).toEqual(open);
  });

  it("refuses another status before reading the body, naming the failure the server gave", () => {
    expect(
      failureOf(() => answered({ status: 200, body }, 201, schema)).detail
    ).toEqual({ code: "STATUS", expected: 201, status: 200 });
    expect(
      failureOf(() =>
        answered(
          { status: 409, body: { error: { code: "already_decided" } } },
          200,
          schema
        )
      ).detail
    ).toEqual({
      code: "STATUS",
      expected: 200,
      status: 409,
      errorCode: "already_decided",
    });
  });

  it("refuses a body its contract does not accept, naming where and not what", () => {
    const failure = failureOf(() =>
      answered(
        { status: 200, body: { id: "a", runs: [{ n: "secret-token" }] } },
        200,
        schema
      )
    );
    expect(failure.detail).toEqual({
      code: "CONTRACT",
      status: 200,
      issues: [{ code: "invalid_type", path: ["runs", 0, "n"] }],
    });
    expect(failure.cause).toBeInstanceOf(z.ZodError);
    expect(failure.message).not.toContain("secret");
    expect(
      failureOf(() => answered({ status: 200, body: undefined }, 200, schema))
        .code
    ).toBe("CONTRACT");
  });
});

describe("refused", () => {
  const reply = { status: 409, body: { error: { code: "already_decided" } } };

  it("accepts the expected status and failure code", () => {
    refused(reply, 409, "already_decided");
  });

  it("accepts where the input was wrong beside the code", () => {
    const issues = [{ code: "too_small", path: ["runs", 0], minimum: 1 }];
    refused(
      { status: 422, body: { error: { code: "invalid_input", issues } } },
      422,
      "invalid_input"
    );
  });

  it("refuses another status, another code, and a body that names no code", () => {
    expect(failureOf(() => refused(reply, 422, "already_decided")).code).toBe(
      "STATUS"
    );
    expect(
      failureOf(() => refused(reply, 409, "organization_closed")).detail
    ).toEqual({
      code: "ERROR_CODE",
      status: 409,
      expected: "organization_closed",
      errorCode: "already_decided",
    });
    expect(
      failureOf(() => refused({ status: 409, body: {} }, 409, "x")).code
    ).toBe("CONTRACT");
  });
});

describe("present", () => {
  it.each([undefined, null])("refuses %s, naming what was missing", (value) => {
    expect(evidenceOf(() => present(value, "the sent message"))).toEqual({
      code: "VALUE_MISSING",
      what: "the sent message",
    });
  });

  it("gives back every other value itself, with the missing kinds taken off its type", () => {
    for (const value of [0, false, "", Number.NaN])
      expect(present(value, "a falsy value")).toBe(value);
    const found = { id: "a" };
    expect(present(found, "the found one")).toBe(found);
    const maybe = (): { id: string } | null | undefined => found;
    expectTypeOf(present(maybe(), "the found one")).toEqualTypeOf<{
      id: string;
    }>();
  });
});

describe("only", () => {
  it.each([
    { values: [], actual: 0 },
    { values: ["a", "b"], actual: 2 },
    { values: [undefined, "b", "c"], actual: 3 },
  ])("refuses $actual values", ({ values, actual }) => {
    expect(evidenceOf(() => only(values, "the runs"))).toEqual({
      code: "WRONG_COUNT",
      what: "the runs",
      expected: 1,
      actual,
    });
  });

  it.each([{ values: [undefined] }, { values: [null] }, { values: Array(1) }])(
    "refuses a single place that holds no value",
    ({ values }) => {
      expect(evidenceOf(() => only(values, "the run"))).toEqual({
        code: "VALUE_MISSING",
        what: "the run",
      });
    }
  );

  it("gives back the single value itself", () => {
    const run = { id: "a" };
    expect(only([run], "the run")).toBe(run);
    expect(only([0], "the count")).toBe(0);
  });
});

describe("ofKind", () => {
  type Plan = { kind: "edit"; id: string } | { kind: "linked"; linkId: string };
  const planned = (kind: Plan["kind"]): Plan =>
    kind === "edit" ? { kind, id: "a" } : { kind, linkId: "b" };

  it("gives back the value itself with the type of that kind", () => {
    const plan = planned("edit");
    const edit = ofKind(plan, "edit", "the plan");
    expect(edit).toBe(plan);
    expectTypeOf(edit).toEqualTypeOf<Plan & { kind: "edit" }>();
    expectTypeOf(edit.id).toEqualTypeOf<string>();
    expectTypeOf(edit).not.toHaveProperty("linkId");
    expect(edit).not.toHaveProperty("linkId");
  });

  it("keeps the fields of a member that carries several kinds", () => {
    type Shared = { kind: "edit" | "linked"; id: string };
    const shared = (): Shared => ({ kind: "edit", id: "a" });
    const edit = ofKind(shared(), "edit", "the plan");
    expect(edit).toEqual({ kind: "edit", id: "a" });
    expectTypeOf(edit).not.toBeNever();
    expectTypeOf(edit.kind).toEqualTypeOf<"edit">();
    expectTypeOf(edit.id).toEqualTypeOf<string>();
  });

  it("refuses another kind and names both", () => {
    expect(
      evidenceOf(() => ofKind(planned("linked"), "edit", "the plan"))
    ).toEqual({
      code: "UNEXPECTED_KIND",
      what: "the plan",
      expected: "edit",
      actual: "linked",
    });
    // @ts-expect-error 없는 갈래의 이름은 받지 않는다.
    expect(() => ofKind(planned("edit"), "gone", "the plan")).toThrow(
      TestEvidenceFailure
    );
  });
});

describe("beforeCall", () => {
  const seen = () => {
    const calls: (readonly unknown[])[] = [];
    return {
      calls,
      see: (args: readonly unknown[]) => {
        calls.push(args);
        return undefined;
      },
    };
  };

  it("sees the arguments as they were passed, before the real call", () => {
    const order: unknown[] = [];
    const real = (...args: unknown[]) => {
      order.push(["real", args]);
      return args.length;
    };
    const watched = beforeCall(real, (args) => {
      order.push(["before", args]);
      return undefined;
    });
    expect([watched(), watched(undefined), watched("a", 1)]).toEqual([0, 1, 2]);
    expect(order).toEqual([
      ["before", []],
      ["real", []],
      ["before", [undefined]],
      ["real", [undefined]],
      ["before", ["a", 1]],
      ["real", ["a", 1]],
    ]);
  });

  it("keeps the receiver, the name and the very answer of the real function", async () => {
    const refusal = new TypeError("the real refusal");
    const answer = Promise.reject(refusal);
    function give(this: { answer: Promise<never> }) {
      return this.answer;
    }
    const { calls, see } = seen();
    const holder = { answer, give: beforeCall(give, see) };
    expect(holder.give()).toBe(answer);
    await expect(answer).rejects.toBe(refusal);
    expect(calls).toEqual([[]]);
    expect(holder.give.name).toBe("give");
  });

  it("does not make the real call when the look before it throws, and lets that failure through", () => {
    const refusal = new RangeError("refused before the call");
    let made = 0;
    const watched = beforeCall(
      () => {
        made++;
      },
      () => {
        throw refusal;
      }
    );
    expect(thrownBy(RangeError, watched)).toBe(refusal);
    expect(made).toBe(0);
  });

  it("gives the look a frozen list of the arguments", () => {
    const watched = beforeCall(
      (...args: string[]) => args,
      (args) => {
        expect(Object.isFrozen(args)).toBe(true);
        return undefined;
      }
    );
    expect(watched("a")).toEqual(["a"]);
  });

  it("is seen through promisify, except where the function carries its own promise form", async () => {
    const { calls, see } = seen();
    await promisify(beforeCall(readFile, see))(import.meta.filename);
    expect(calls).toHaveLength(1);
    const own = Object.assign(() => undefined, {
      [promisify.custom]: async () => "its own form",
    });
    expect(await promisify(beforeCall(own, see))()).toBe("its own form");
    expect(calls).toHaveLength(1);
  });

  it("keeps the type of the real function and refuses a look that answers something", () => {
    expectTypeOf(beforeCall(readFile, () => undefined)).toEqualTypeOf<
      typeof readFile
    >();
    // @ts-expect-error 약속을 돌려주는 관찰은 진짜 호출보다 늦게 볼 수 있다.
    beforeCall(readFile, async () => undefined);
    // @ts-expect-error 관찰은 진짜 답을 바꾸지 못한다.
    beforeCall(readFile, () => "another answer");
  });
});
