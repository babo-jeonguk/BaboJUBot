// 시험할 프로그램보다 먼저 도는 코드(`--import`). 파일 작업 앞마다 한 단계씩 세고, 정한 단계에서 폴더나 파일을 바꿔치고 되돌린다.
// 바꿔치기가 어떻게 끝났는지는 프로그램이 끝날 때 `plan.record`에 남긴다: 시험은 그 기록으로 경쟁이 실제로 있었는지 본다.
import fs from "node:fs";
import type {
  SwapRacePlan,
  SwapRaceRecord,
  SwapRaceStep,
} from "../swap-race-support.ts";
import "./hooks.ts";
import {
  isListOf,
  isNumber,
  isObjectOf,
  isOneOf,
  isText,
  readJson,
  type Is,
} from "../json-read-support.ts";
import { fileOperations, watchOperations } from "./operations.ts";

const isPlan: Is<SwapRacePlan> = isObjectOf({
  swapAt: isNumber,
  restoreAt: isNumber,
  from: isText,
  to: isText,
  kind: isOneOf("dir", "file", "move"),
  watched: isListOf(isOneOf(...fileOperations)),
  record: isText,
});
const plan = readJson(process.env.PLAN ?? "", isPlan, "PLAN");
const kept = `${plan.from}-kept`;
const record: SwapRaceRecord = {
  steps: 0,
  swap: { state: "not_reached" },
  restore: { state: "not_reached" },
};

/** 파일 작업을 차례로 하고, 실패하면 그 전에 몇 개가 끝났는지 남긴다. */
function attempted(operations: readonly (() => void)[]): SwapRaceStep {
  let completed = 0;
  try {
    for (const operation of operations) {
      operation();
      completed++;
    }
    return { state: "done" };
  } catch (error) {
    if (!(error instanceof Error)) throw error;
    const code =
      "code" in error && typeof error.code === "string"
        ? error.code
        : undefined;
    return { state: "failed", completed, code, message: error.message };
  }
}

function place() {
  switch (plan.kind) {
    case "move":
      return fs.renameSync(plan.to, plan.from);
    case "dir":
    case "file":
      return fs.symlinkSync(plan.to, plan.from, plan.kind);
  }
}
function takeAway() {
  switch (plan.kind) {
    case "move":
      return fs.renameSync(plan.from, plan.to);
    case "dir":
    case "file":
      return fs.unlinkSync(plan.from);
  }
}
const swap = [() => fs.renameSync(plan.from, kept), place];
const restore = [takeAway, () => fs.renameSync(kept, plan.from)];

function tick() {
  record.steps++;
  if (record.steps === plan.swapAt) record.swap = attempted(swap);
  // 바꿔치지 못했으면 되돌릴 것이 없다: 되돌리기는 원래 파일을 지운다.
  if (record.steps === plan.restoreAt && record.swap.state === "done")
    record.restore = attempted(restore);
}

watchOperations({
  before: (on) => {
    if (plan.watched.includes(on)) tick();
  },
});
process.on("exit", () => fs.writeFileSync(plan.record, JSON.stringify(record)));
