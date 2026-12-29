// 시험할 프로그램보다 먼저 도는 코드(`--import`). 정한 파일 작업의 앞이나 뒤에서 `PLAN`의 단계를 한다: 무작위 반복이 아니라 정해진 한 시점이다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import {
  isFilledListOf,
  isListOf,
  isMaybe,
  isNumber,
  isObjectOf,
  isOneOf,
  isText,
  readJson,
  type Is,
} from "../json-read-support.ts";
import type { PlannedAction, PlannedStep } from "../swap-race-support.ts";
import "./hooks.ts";
import {
  fileOperations,
  plannedFileActions,
  watchOperations,
  type FileOperation,
} from "./operations.ts";

const isOperations = isListOf(isOneOf(...fileOperations));
const isAction = (value: unknown): value is PlannedAction =>
  isFilledListOf(isText)(value) &&
  (isOneOf(...plannedFileActions)(value[0]) ||
    (value[0] === "exec" && value.length > 1));
const isStep: Is<PlannedStep> = isObjectOf({
  on: isOperations,
  when: isOneOf("before", "after"),
  name: isMaybe(isText),
  matching: isMaybe(isText),
  nth: isMaybe(isNumber),
  every: isMaybe(isOneOf(true)),
  actions: isMaybe(isListOf(isAction)),
  fails: isMaybe(isText),
});
const steps = readJson(process.env.PLAN ?? "", isListOf(isStep), "PLAN").map(
  (step) => ({ ...step, seen: 0 })
);

function act(action: PlannedAction) {
  switch (action[0]) {
    case "exec": {
      const [, program, ...args] = action;
      execFileSync(program, args, { timeout: 10_000, killSignal: "SIGKILL" });
      return;
    }
    case "linkSync":
    case "mkdirSync":
    case "renameSync":
    case "symlinkSync":
    case "unlinkSync":
    case "writeFileSync": {
      const [operation, ...args] = action;
      Reflect.apply(fs[operation], fs, args);
    }
  }
}

/** 그 작업이 실패할 오류. */
const planned = (code: string) => Object.assign(new Error(code), { code });

function due(step: (typeof steps)[number], target: unknown) {
  if (step.name !== undefined && target !== step.name) return false;
  if (step.matching !== undefined) {
    if (!new RegExp(step.matching).test(String(target))) return false;
  }
  step.seen++;
  return step.every === true || step.seen === (step.nth ?? 1);
}

const at =
  (when: PlannedStep["when"]) => (on: FileOperation, target: unknown) => {
    for (const step of steps) {
      if (step.when !== when || !step.on.includes(on) || !due(step, target))
        continue;
      for (const action of step.actions ?? []) act(action);
      if (step.fails !== undefined) throw planned(step.fails);
    }
  };

watchOperations({ before: at("before"), after: at("after") });
