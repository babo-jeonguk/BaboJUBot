import { stageTierMs } from "@babojubot/process/test-support";
import { tieredTest } from "../../owner.ts";

const test = tieredTest("quick");

test("changes its own timeout", () => {
  test.setTimeout(stageTierMs.step);
});

test("keeps the tier's timeout", () => {});
