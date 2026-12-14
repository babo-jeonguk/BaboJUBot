import { it } from "vitest";
import { testFolders } from "../test-folders.ts";
import { stageTierMs } from "../test-tiers.ts";

it("is declared before its owner", () => {});

testFolders({ tier: "quick" });

it("sets its own timeout", () => {}, stageTierMs.step);

it("keeps the tier's timeout", () => {});
