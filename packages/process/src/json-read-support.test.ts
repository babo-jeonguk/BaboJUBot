import { expect, it } from "vitest";
import { failureOf } from "./failure-of-support.ts";
import {
  isEither,
  isListOf,
  isMaybe,
  isNumber,
  isObjectOf,
  isOneOf,
  isText,
  JsonReadFailure,
  readJson,
} from "./json-read-support.ts";

const isEnd = isObjectOf({
  code: isEither(isNumber, isOneOf(null)),
  lines: isListOf(isText),
  reason: isMaybe(isOneOf("held", "gone")),
});

const refusalOf = (text: string): unknown => {
  try {
    return readJson(text, isEnd, "/runs/end.json");
  } catch (failure) {
    return failure;
  }
};

it.each([
  { code: 0, lines: [] },
  { code: null, lines: ["ready"], reason: "held", more: 1 },
])("reads JSON of the shape it was given: %j", (value) => {
  expect(readJson(JSON.stringify(value), isEnd, "/runs/end.json")).toEqual(
    value
  );
});

it.each([
  ["a missing field", { lines: [] }],
  ["a field of another type", { code: "0", lines: [] }],
  ["a list with another value in it", { code: 0, lines: ["ready", 1] }],
  ["an unknown name", { code: 0, lines: [], reason: "lost" }],
  ["a list where an object belongs", []],
  ["nothing", null],
])("refuses %s, naming where it came from", (_what, value) => {
  expect(refusalOf(JSON.stringify(value))).toEqual(
    failureOf(JsonReadFailure, {
      code: "WRONG_SHAPE",
      source: "/runs/end.json",
    })
  );
});

it("refuses text that is not JSON, naming where it came from, with the reading failure as its cause", () => {
  expect(refusalOf("{")).toEqual(
    failureOf(JsonReadFailure, {
      code: "NOT_JSON",
      source: "/runs/end.json",
      cause: expect.any(SyntaxError),
    })
  );
});
