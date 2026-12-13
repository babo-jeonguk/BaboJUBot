import { tieredTest } from "../owner.ts";

const test = tieredTest("quick");

test("stays outside any stage past its tier", async () => {
  await new Promise<void>(() => {});
});
