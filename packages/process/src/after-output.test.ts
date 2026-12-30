// 출력한 뒤 바로 process.exit()하면 파이프로 이어진 표준 출력·오류에 아직 쓰지 못한 출력이 버려진다
// (POSIX의 파이프 쓰기는 비동기다, Node 문서 process `A note on process I/O`). 4MB를 쓰고 바로 끝낸 자식에서 부모가 받은 것은 146176바이트였다.
import { spawn } from "node:child_process";
import { expect, it } from "vitest";
import { testFolders } from "./test-folders.ts";
import { needs } from "./vitest-needs-support.ts";

declare module "./within-support.ts" {
  interface StageCodes {
    /** 출력을 마저 보낸 프로그램이 끝나기를 기다리는 단계. */
    AFTER_OUTPUT_EXIT: Record<string, never>;
  }
}

const owner = testFolders({ tier: "process" });
const helper = new URL("./after-output.ts", import.meta.url).href;
const clocks = new URL("./clock.ts", import.meta.url).href;
const handClocks = new URL("./test-support.ts", import.meta.url).href;
const size = 4 << 20;

/** `body`를 도는 프로그램. 표준 입력에서 첫 조각을 받은 뒤 시작한다. */
function program(body: string) {
  const child = owner.ownChild(() =>
    spawn(
      process.execPath,
      [
        "--input-type=module",
        "-e",
        `import { afterOutput } from ${JSON.stringify(helper)};
import { realClock } from ${JSON.stringify(clocks)};
import { manualClock } from ${JSON.stringify(handClocks)};
process.stdin.once("data", async () => {
  process.stdin.destroy();
  ${body}
});`,
      ],
      { stdio: ["pipe", "pipe", "pipe"] }
    )
  );
  return {
    child,
    exited: owner.observe(child, "exit"),
    closed: owner.observe(child, "close"),
  };
}

it("hands back the exit code once everything written to stdout and stderr has reached the pipe", async () => {
  const { child, closed } = program(`
  process.stdout.write("o".repeat(${size}));
  process.stderr.write("e".repeat(${size}));
  process.exit(await afterOutput(3));`);
  const received = { stdout: 0, stderr: 0 };
  child.stdout.on("data", (chunk: Buffer) => (received.stdout += chunk.length));
  child.stderr.on("data", (chunk: Buffer) => (received.stderr += chunk.length));
  child.stdin.write("go\n");
  expect(await owner.wait(closed, "AFTER_OUTPUT_EXIT")).toEqual([3, null]);
  expect(received).toEqual({ stdout: size, stderr: size });
});

/** 읽는 쪽이 닫힌 표준 출력에 쓴 뒤 `asked`로 끝내는 프로그램의 종료 코드와, 표준 오류에 남긴 그 코드. */
async function endedWithoutReader(asked: string) {
  const { child, closed } = program(`
  process.stdout.write("x".repeat(${1 << 20}));
  const code = await afterOutput(${asked});
  process.stderr.write("handed back " + code);
  process.exit(await afterOutput(code));`);
  let stderr = "";
  child.stderr.on("data", (chunk: Buffer) => (stderr += String(chunk)));
  child.stdout.destroy();
  child.stdin.write("go\n");
  const [code] = await owner.wait(closed, "AFTER_OUTPUT_EXIT");
  return { code, stderr };
}

it.each([
  { asked: "0", code: 1 },
  { asked: "3", code: 3 },
  {
    asked: "({ stdout, stderr }) => (stdout ? 0 : 4) + (stderr ? 0 : 8)",
    code: 4,
  },
])(
  "hands back $code for $asked when only stdout could not be written",
  async ({ asked, code }) => {
    expect(await endedWithoutReader(asked)).toEqual({
      code,
      stderr: `handed back ${code}`,
    });
  }
);

it("tells the function that both outputs went through when they did", async () => {
  const { child, closed } = program(`
  process.exit(await afterOutput(({ stdout, stderr }) => stdout && stderr ? 5 : 6));`);
  child.stdout.resume();
  child.stderr.resume();
  child.stdin.write("go\n");
  expect(await owner.wait(closed, "AFTER_OUTPUT_EXIT")).toEqual([5, null]);
});

/** 아무도 읽지 않는 파이프를 채운 프로그램. */
const unread = (body: string) =>
  program(`
  process.stdout.write("x".repeat(${size}));
  ${body}`);

it(
  "ends in a hurry although nobody reads the output",
  needs("unblocked-pipe-writes"),
  async () => {
    const { child, exited } = unread(
      `process.exit(await afterOutput(130, { urgent: realClock }));`
    );
    child.stdin.write("go\n");
    expect(await owner.wait(exited, "AFTER_OUTPUT_EXIT")).toEqual([130, null]);
  }
);

it(
  "keeps the code of a hurried end when an ordinary end finishes after it",
  needs("unblocked-pipe-writes"),
  async () => {
    const { child, closed } = unread(`
  const ordinary = afterOutput(0);
  const hurried = await afterOutput(1, { urgent: realClock });
  process.stderr.write("hurried");
  process.exit((await ordinary) === hurried && (await afterOutput(0)) === hurried ? hurried : 9);`);
    // 급한 끝이 정해진 뒤에야 읽기 시작해, 정상 끝이 기다리던 출력이 그때 흘러간다.
    child.stderr.once("data", () => child.stdout.resume());
    child.stdin.write("go\n");
    expect(await owner.wait(closed, "AFTER_OUTPUT_EXIT")).toEqual([1, null]);
  }
);

it(
  "does not start the time of a hurried end over when it is asked again",
  needs("unblocked-pipe-writes"),
  async () => {
    // 시한이 1ms 남은 때 다시 부른다. 그 1ms 뒤에 남은 타이머가 있으면 시한이 새로 시작된 것이다.
    const { child, exited } = unread(`
  const clock = manualClock();
  const first = afterOutput(1, { urgent: clock });
  clock.advance(clock.untilNext() - 1);
  const again = afterOutput(2, { urgent: clock });
  clock.advance(1);
  const over = clock.scheduled().length === 0;
  process.exit(over && (await first) === 1 && (await again) === 1 ? 1 : 9);`);
    child.stdin.write("go\n");
    expect(await owner.wait(exited, "AFTER_OUTPUT_EXIT")).toEqual([1, null]);
  }
);
