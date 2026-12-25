import { expect, it } from "vitest";
import { diagnosticsIn, loggedDiagnostics } from "./test-support.ts";

const fields = { file: 'a (b) {"c":1}\n[d.e] f', list: ["x", 1, null] };
const lines = () => [
  `[a.all] it's kept; see (this) ${JSON.stringify(fields)} (EACCES)`,
  `[a.fields] it is kept ${JSON.stringify(fields)}`,
  "[a.cause] it is kept (unknown)",
  "[a.bare] it is kept",
];
const read = () => [
  { event: "a.all", fields, cause: "EACCES" },
  { event: "a.fields", fields },
  { event: "a.cause", cause: "unknown" },
  { event: "a.bare" },
];

it("reads the event, the fields and the cause of each logged line", () => {
  expect(loggedDiagnostics(lines().map((line) => [line]))).toEqual(read());
});

it("finds the diagnostics among the other lines a program printed", () => {
  const output = ["ready on port 1", ...lines(), "[group] other", ""];
  expect(diagnosticsIn(output.join("\r\n"))).toEqual(read());
});

it.each([
  [["[a.b] it failed", new Error("x")]],
  [["[group] it failed"]],
  [["it failed"]],
  [[]],
])("refuses a log call that is not one diagnostic line: %j", (call) => {
  expect(() => loggedDiagnostics([call])).toThrow();
});
