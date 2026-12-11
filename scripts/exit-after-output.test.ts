// 스크립트가 출력한 뒤 바로 process.exit()하면 파이프로 이어진 표준 출력·오류에 아직 쓰지 못한 출력이 버려진다
// (POSIX의 파이프 쓰기는 비동기다, Node 문서 process `A note on process I/O`). 4MB를 쓰고 바로 끝낸 자식에서 부모가 받은 것은 146176바이트였다.
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import {
  childCommandMs,
  folderMakeMs,
  withOwner,
} from "@babojubot/process/test-cleanup";
import { within } from "@babojubot/process/test-support";

// 같은 폴더의 도움을 URL로 바로 푼다. URL의 pathname은 퍼센트 인코딩된 글이라 파일 경로나 다른 파일 URL의 재료가 아니다.
const helper = new URL("./exit-after-output.ts", import.meta.url).href;
const size = 4 << 20;

function run(code: string) {
  const result = spawnSync(
    process.execPath,
    ["--input-type=module", "-e", code],
    {
      encoding: "utf8",
      maxBuffer: 64 << 20,
      timeout: childCommandMs,
      killSignal: "SIGKILL",
    }
  );
  assert.ifError(result.error);
  assert.equal(result.signal, null, result.stderr.slice(-200));
  return result;
}

test("hands back the exit code once everything written to stdout and stderr has reached the pipe", () => {
  const result = run(
    `import { afterOutput } from ${JSON.stringify(helper)};\nprocess.stdout.write("o".repeat(${size}));\nprocess.stderr.write("e".repeat(${size}));\nprocess.exit(await afterOutput(3));\n`
  );
  assert.equal(result.status, 3, result.stderr.slice(-200));
  assert.equal(result.stdout.length, size);
  assert.equal(result.stderr.length, size);
});

// checkout 경로에 공백·`%`가 있으면 pathname을 다시 파일 URL로 만들 때 `%20`이 `%2520`이 되어 도움 파일을 찾지 못한다.
test("resolves the helper by URL from a path holding a space and a percent sign", () =>
  withOwner(async (owner) => {
    const folder = path.join(
      await owner.within(
        owner.make("exit-after-output-"),
        folderMakeMs,
        "the exit-after-output folder was not made"
      ),
      "a dir %25 here"
    );
    mkdirSync(folder);
    copyFileSync(
      fileURLToPath(new URL("./exit-after-output.ts", import.meta.url)),
      path.join(folder, "exit-after-output.ts")
    );
    // 옮긴 도움이 저장소의 패키지를 가져가도록 node_modules를 잇는다.
    symlinkSync(
      fileURLToPath(new URL("../node_modules", import.meta.url)),
      path.join(folder, "node_modules"),
      "junction"
    );
    const script = path.join(folder, "driver.mjs");
    writeFileSync(
      script,
      `const { afterOutput } = await import(new URL("./exit-after-output.ts", import.meta.url).href);
process.stdout.write("o".repeat(${size}));
process.stderr.write("e".repeat(${size}));
process.exit(await afterOutput(3));
`
    );
    const result = spawnSync(process.execPath, [script], {
      encoding: "utf8",
      maxBuffer: 64 << 20,
      timeout: childCommandMs,
      killSignal: "SIGKILL",
    });
    assert.ifError(result.error);
    assert.equal(result.signal, null, result.stderr.slice(-200));
    assert.equal(result.status, 3, result.stderr.slice(-200));
    assert.equal(result.stdout, "o".repeat(size));
    assert.equal(result.stderr, "e".repeat(size));
  }));

// 부모가 자식 표준 출력의 읽는 쪽을 먼저 닫아 쓰기가 EPIPE로 실패하게 하고, 자식은 신호(표준 입력)를 받은 뒤에야 쓴다.
// exit 때는 표준 오류가 아직 열려 있을 수 있어 종료와 출력의 끝을 모두 상한 안에 확인한 뒤 단언한다.
test("hands back 1 instead of 0, and keeps any other code, when the output cannot be written", () =>
  withOwner(async (owner) => {
    const folder = await owner.within(
      owner.make("exit-after-output-pipe-"),
      folderMakeMs,
      "the exit-after-output folder was not made"
    );
    const driver = path.join(folder, "driver.mjs");
    writeFileSync(
      driver,
      `import { afterOutput } from ${JSON.stringify(helper)};
process.stdin.once("data", async () => {
  process.stdout.write("x".repeat(${1 << 20}));
  const code = await afterOutput(Number(process.argv[2]));
  process.stderr.write("handed back " + code + "\\n");
  process.exit(code);
});
`
    );
    for (const [asked, expected] of [
      [0, 1],
      [3, 3],
    ] as const) {
      const child = owner.ownChild(() =>
        spawn(process.execPath, [driver, String(asked)], {
          stdio: ["pipe", "pipe", "pipe"],
        })
      );
      const exited = once(child, "exit");
      const ended = Promise.all([
        exited,
        once(child.stderr, "end"),
        once(child.stdout, "close"),
        once(child, "close"),
      ]);
      let stderr = "";
      child.stderr.on("data", (chunk: Buffer) => (stderr += String(chunk)));
      child.stdout.destroy();
      child.stdin.write("go\n");
      const [[code]] = await within(
        ended,
        60_000,
        "the driver or its output did not end"
      );
      assert.equal(code, expected, stderr);
      assert.equal(stderr, `handed back ${expected}\n`);
    }
  }));
