import { it } from "vitest";
import { testFolders } from "../test-folders.ts";

// 이 실행의 스위트 문맥은 quick이다(vitest.config.ts).
testFolders({ tier: "process" });

it("runs a process file in a quick suite", () => {});
