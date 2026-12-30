// cross-spawn의 공개된 `spawn`으로 인수(JSON의 base64)가 적은 프로그램을 띄우고, 그 끝을 JSON으로 알린다.
// cross-spawn은 찾지 못한 프로그램의 `exit`를 `error`로 바꾸므로, 시험의 소유자는 그 자식 대신 이 프로그램을 갖는다.
import crossSpawn from "cross-spawn";
import { z } from "zod";
import { combinedFailure, combinedParts } from "@babojubot/contracts";
import { FakeFault } from "@babojubot/process/fake-end";

const launchShape = z.strictObject({
  command: z.string(),
  args: z.array(z.string()),
  cwd: z.string(),
  env: z.record(z.string(), z.string()),
});
const failuresShape = z.array(
  z.object({ code: z.string().optional(), message: z.string() })
);
const [launch] = process.argv.slice(2);
if (launch === undefined)
  throw new FakeFault({ code: "BAD_USAGE", usage: "cross-spawn-end <launch>" });
const { command, args, ...options } = launchShape.parse(
  JSON.parse(Buffer.from(launch, "base64").toString("utf8"))
);
const child = crossSpawn(command, args, {
  ...options,
  stdio: ["ignore", "pipe", "pipe"],
});
let failed: { failure: unknown } | undefined;
child.on("error", (error) => {
  failed = {
    failure: failed
      ? combinedFailure([failed.failure, error], "the program failed")
      : error,
  };
});
const stdout: Buffer[] = [];
const stderr: Buffer[] = [];
child.stdout?.on("data", (chunk: Buffer) => stdout.push(chunk));
child.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk));
// 끝은 `exit`가 `error`로 바뀌어도 오는 `close`로 본다.
child.once("close", (code, signal) => {
  const failures = failuresShape.parse(
    failed ? combinedParts(failed.failure) : []
  );
  const [failure, ...more] = failures;
  process.stdout.write(
    JSON.stringify(
      failure === undefined
        ? {
            kind: "ended",
            code,
            signal,
            stdout: Buffer.concat(stdout).toString("utf8"),
            stderr: Buffer.concat(stderr).toString("utf8"),
          }
        : failure.code === "ENOENT" && more.length === 0
          ? { kind: "missing" }
          : { kind: "failed", failures }
    )
  );
});
