import { writeFile } from "node:fs/promises";
import { it } from "vitest";
import { drivenTestFolders } from "./test-folders.ts";

// 바깥 시험(test-folders.test.ts)이 vitest.driven-end.config.ts로 따로 실행한다. 정리를 시험이 직접 부르는 소유자를 쓰되 본문은
// 정리를 부르지 않고 끝난다. 같은 정리가 시험 끝에 돌면 놓기가 받은 값을 흔적 파일(DRIVEN_END_TRACE)에 쓴다.
const trace = process.env.DRIVEN_END_TRACE;
if (!trace) throw new Error("DRIVEN_END_TRACE is not set");

it("leaves its cleanup uncalled in the body", async () => {
  const test = drivenTestFolders();
  await test.acquire(
    async () => "held",
    (value) => writeFile(trace, value),
    "the held value"
  );
});
