import { beforeEach, it } from "vitest";
import { testFolders } from "../test-folders.ts";

testFolders({ tier: "quick" });

beforeEach(async () => {
  await new Promise<void>(() => {});
});

it("never starts its body", () => {});
