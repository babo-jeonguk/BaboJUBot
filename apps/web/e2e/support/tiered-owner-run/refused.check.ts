import { tieredTest } from "../owner.ts";

const test = tieredTest("process");

test("runs in a suite that does not cover its tier", ({}, testInfo) => {
  testInfo.annotations.push({
    type: "received",
    description: JSON.stringify("the body ran"),
  });
});
