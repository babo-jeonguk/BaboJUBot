import { describe, expect, it } from "vitest";
import { z } from "zod";
import { answered, refused, ReplyFailure, replyOf } from "./testing.ts";

const schema = z.object({
  id: z.string(),
  runs: z.array(z.object({ n: z.number() })),
});
const body = { id: "a", runs: [{ n: 1 }] };

const failureOf = (read: () => unknown) => {
  try {
    read();
  } catch (error) {
    if (error instanceof ReplyFailure) return error;
    throw error;
  }
  throw new Error("the reply was accepted");
};

describe("replyOf", () => {
  it("reads JSON, and an empty body as no value", () => {
    expect(replyOf(200, JSON.stringify(body))).toEqual({ status: 200, body });
    expect(replyOf(200, "null")).toEqual({ status: 200, body: null });
    expect(replyOf(204, "")).toEqual({ status: 204, body: undefined });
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
    expect(
      answered({ status: 201, body: { ...body, added: true } }, 201, schema)
    ).toEqual(body);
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
