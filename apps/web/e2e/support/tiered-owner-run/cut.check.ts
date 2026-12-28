import { tieredTest } from "../owner.ts";

const test = tieredTest("quick");

test("still runs when the run is cut", async () => {
  await test.step("stays until the run is cut", () =>
    new Promise<void>(() => {}));
});

test("starts only after the test that was cut", () => {});
