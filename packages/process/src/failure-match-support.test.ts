import { isDeepStrictEqual } from "node:util";
import { combinedFailure } from "@babojubot/contracts";
import { expect, it } from "vitest";
import { sameAs } from "./failure-of-support.ts";
import {
  failureNodes,
  failureShape,
  isFailureOf,
} from "./failure-match-support.ts";

class Refused extends Error {
  override readonly name: string = "Refused";
  readonly code: string;
  readonly detail: { path: string };
  constructor(code: string, path: string) {
    super(`${path} was refused (${code})`);
    this.code = code;
    this.detail = { path };
  }
}

class Inherited extends Refused {
  override readonly name = "Inherited";
}
Object.defineProperty(Inherited.prototype, "shared", {
  value: "on the prototype",
});

const equals = (actual: unknown, expected: unknown) =>
  isDeepStrictEqual(actual, expected);

it("matches a failure of the class whose written fields hold those values", () => {
  const refused = new Refused("EACCES", "/a");
  expect(
    isFailureOf(
      refused,
      Refused,
      { code: "EACCES", detail: { path: "/a" } },
      equals
    )
  ).toBe(true);
  expect(isFailureOf(new Inherited("EACCES", "/a"), Refused, {}, equals)).toBe(
    true
  );
});

it("does not match another class, a value that is not a failure, or a different field value", () => {
  expect(isFailureOf(new Error("/a"), Refused, {}, equals)).toBe(false);
  expect(isFailureOf({ code: "EACCES" }, Refused, {}, equals)).toBe(false);
  expect(
    isFailureOf(new Refused("EACCES", "/a"), Refused, { code: "EPERM" }, equals)
  ).toBe(false);
  expect(
    isFailureOf(
      new Refused("EACCES", "/a"),
      Refused,
      { detail: { path: "/b" } },
      equals
    )
  ).toBe(false);
});

it("does not match a field the failure does not hold as its own", () => {
  expect(
    isFailureOf(
      new Inherited("EACCES", "/a"),
      Inherited,
      { shared: "on the prototype" },
      equals
    )
  ).toBe(false);
  expect(
    isFailureOf(
      new Refused("EACCES", "/a"),
      Refused,
      { missing: undefined },
      equals
    )
  ).toBe(false);
});

it("leaves the fields it is not given unchecked and compares each given one with the comparison it is given", () => {
  const compared: unknown[][] = [];
  const refused = new Refused("EACCES", "/a");
  expect(
    isFailureOf(refused, Refused, { code: "anything" }, (actual, expected) => {
      compared.push([actual, expected]);
      return true;
    })
  ).toBe(true);
  expect(compared).toEqual([["EACCES", "anything"]]);
});

it("judges two failures that differ only in their text alike", () => {
  const first = new Refused("EACCES", "/a");
  const second = new Refused("EACCES", "/a");
  Object.defineProperty(second, "message", { value: "another text" });
  const verdicts = (failure: Refused) =>
    [{}, { code: "EACCES" }, { code: "EPERM" }].map((fields) =>
      isFailureOf(failure, Refused, fields, equals)
    );
  expect(verdicts(first)).toEqual([true, true, false]);
  expect(verdicts(second)).toEqual(verdicts(first));
});

it("shapes a failure as its class, its text to show, and its own fields, and other values as they are", () => {
  const cause = new Error("inner");
  const refused = new Refused("EACCES", "/a");
  Object.defineProperty(refused, "cause", { value: cause });
  expect(failureShape(refused)).toEqual({
    kind: "Refused",
    message: "/a was refused (EACCES)",
    fields: { code: "EACCES", detail: { path: "/a" }, cause: sameAs(cause) },
  });
  expect(failureShape("not a failure")).toBe("not a failure");
  expect(failureShape(undefined)).toBe(undefined);
});

it("lists the nodes of a failure tree depth first: itself, each of its errors, then its cause", () => {
  const deepest = new Error("deepest");
  const first = new Error("first", { cause: deepest });
  const inner = new Error("inner");
  const other = new Error("other");
  const nested = combinedFailure([inner, other], "nested");
  const cause = new Error("cause");
  const top = combinedFailure([first, nested], "top", { cause });
  const nodes = failureNodes(top);
  expect(nodes).toHaveLength(7);
  for (const [index, node] of [
    top,
    first,
    deepest,
    nested,
    inner,
    other,
    cause,
  ].entries())
    expect(nodes[index]).toBe(node);
  expect(failureNodes("plain")).toEqual(["plain"]);
});
