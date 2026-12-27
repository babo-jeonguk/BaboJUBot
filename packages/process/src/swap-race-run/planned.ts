// 시험할 프로그램보다 먼저 도는 코드(`--import`). 정한 파일 작업의 앞이나 뒤에서 `PLAN`의 단계를 한다: 무작위 반복이 아니라 정해진 한 시점이다.
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import type { PlannedAction, PlannedStep } from "../swap-race-support.ts";
import "./hooks.ts";
import { watchOperations, type FileOperation } from "./operations.ts";

const steps = (JSON.parse(process.env.PLAN ?? "") as PlannedStep[]).map(
  (step) => ({ ...step, seen: 0 })
);

function act([operation, ...args]: PlannedAction) {
  switch (operation) {
    case "exec":
      return execFileSync(args[0]!, args.slice(1), {
        timeout: 10_000,
        killSignal: "SIGKILL",
      });
    case "linkSync":
    case "mkdirSync":
    case "renameSync":
    case "symlinkSync":
    case "unlinkSync":
    case "writeFileSync": {
      const run = fs[operation] as (...args: string[]) => unknown;
      return run(...args);
    }
  }
}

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
      if (step.fails !== undefined)
        throw Object.assign(new Error(step.fails), { code: step.fails });
    }
  };

watchOperations({ before: at("before"), after: at("after") });
