import { TestEvidenceFailure } from "@babojubot/contracts/testing";
import { missingOn, testSystem } from "@babojubot/process/test-needs";
import { requires } from "../needs.ts";
import { tieredTest } from "../owner.ts";

const test = tieredTest("quick");
const lacksJob = missingOn("windows-job", testSystem());

test("needs what this system lacks", ({ owner: _ }) => {
  requires(lacksJob ? "windows-job" : "posix-tree-cleanup");
  throw new TestEvidenceFailure({
    code: "UNEXPECTED_CALL",
    what: "the rest of a body whose need is missing",
  });
});

test("needs what this system has", ({ owner: _ }) => {
  requires(lacksJob ? "posix-tree-cleanup" : "windows-job");
});
