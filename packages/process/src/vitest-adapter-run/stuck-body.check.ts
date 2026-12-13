import { it } from "vitest";
import { testFolders } from "../test-folders.ts";

testFolders({ tier: "quick" });

it("stays outside any stage past its tier", async () => {
  await new Promise<void>(() => {});
});
