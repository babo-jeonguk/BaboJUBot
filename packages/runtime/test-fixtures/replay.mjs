// Synthetic/reviewed recordings use the same subprocess boundary as the provider.
// No model or network requests. Mismatched input fails closed.
import { readFile } from "node:fs/promises";
import { createInterface } from "node:readline";
import {
  endActed,
  expectSubcommand,
  FakeFault,
} from "@babojubot/process/fake-end";
const recordingFile = process.argv[2];
if (recordingFile === undefined)
  throw new FakeFault({
    code: "BAD_USAGE",
    usage: "replay.mjs <recording> <arguments...>",
  });
const recording = JSON.parse(await readFile(recordingFile, "utf8"));
if (process.argv.includes("--version")) {
  console.log(recording.version ?? "9.9.9 (Claude Code)");
  await endActed(0);
}
if (process.argv.includes("login") && process.argv.includes("status"))
  await endActed(0);
if (recording.subcommand !== undefined)
  expectSubcommand(process.argv.slice(3), recording.subcommand);
for (const [flag, value] of Object.entries(recording.argv ?? {})) {
  const i = process.argv.indexOf(flag);
  if (i < 0 || (value !== true && process.argv[i + 1] !== value))
    throw new FakeFault({
      code: "UNEXPECTED_REQUEST",
      request: `${flag} ${process.argv[i + 1]}`,
    });
}
for (const [flag, content] of Object.entries(recording.argvFile ?? {})) {
  const i = process.argv.indexOf(flag);
  const file = i < 0 ? undefined : process.argv[i + 1];
  if (file === undefined || (await readFile(file, "utf8")) !== content)
    throw new FakeFault({
      code: "UNEXPECTED_REQUEST",
      request: `the file of ${flag}`,
    });
}
const input = createInterface({ input: process.stdin })[Symbol.asyncIterator]();
function matches(actual, expected) {
  if (expected && typeof expected === "object")
    return Object.entries(expected).every(([k, v]) => matches(actual?.[k], v));
  return actual === expected;
}
for (const step of recording.steps) {
  if (step.input) {
    const line = await input.next();
    if (line.done || !matches(JSON.parse(line.value), step.input))
      throw new FakeFault({
        code: "UNEXPECTED_REQUEST",
        request: line.done ? "the end of input" : line.value,
      });
  }
  // 입력이 닫히기를 기다린다. 닫히지 않고 다른 줄이 오면 실패한다.
  if (step.inputEnd) {
    const line = await input.next();
    if (!line.done)
      throw new FakeFault({ code: "UNEXPECTED_REQUEST", request: line.value });
  }
  // 끌 때까지 머문다. 뒤의 단계는 오지 않는다.
  if (step.hang) {
    setInterval(() => {}, 1000);
    await new Promise(() => {});
  }
  if (step.stdout !== undefined) process.stdout.write(step.stdout);
  if (step.frame) process.stdout.write(JSON.stringify(step.frame) + "\n");
  if (step.exit !== undefined) await endActed(step.exit);
}
process.stdin.resume();
