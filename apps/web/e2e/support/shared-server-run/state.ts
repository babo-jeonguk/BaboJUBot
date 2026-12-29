import { present } from "@babojubot/contracts/testing";
import { readFileSync, writeFileSync } from "node:fs";
import { failureNodes } from "@babojubot/process/test-support";
import {
  sharedRunStateSchema,
  type SharedCleanup,
  type SharedRunFailureCode,
  type SharedRunState,
  type SharedServerAfter,
} from "./state-shape.ts";

// 안쪽 실행이 바깥 시험(../shared-server.spec.ts)에 넘기는 상태 파일(SHARED_SERVER_RUN_STATE)의 읽고 쓰기와, 안쪽 실행이 일부러 내는 실패.
// 시험 파일(`*.check.*`)과 따로 두어 바깥 시험이 불러도 안쪽 시험을 등록하지 않는다.

function intendedMessage(code: SharedRunFailureCode) {
  switch (code) {
    case "BODY_FAILED":
      return "body failed on purpose";
    case "SETUP_FAILED":
      return "setup failed on purpose";
  }
}

export class SharedRunFailure extends Error {
  override readonly name = "SharedRunFailure";
  readonly code: SharedRunFailureCode;
  constructor(code: SharedRunFailureCode) {
    super(intendedMessage(code));
    this.code = code;
  }
}

export const stateFile = () =>
  present(process.env.SHARED_SERVER_RUN_STATE, "SHARED_SERVER_RUN_STATE");

export function writeState(state: SharedRunState) {
  writeFileSync(stateFile(), JSON.stringify(state));
}

/** 바깥 시험은 자기가 정한 파일(`file`)을 읽는다. */
export function readState(file = stateFile()) {
  return sharedRunStateSchema.parse(JSON.parse(readFileSync(file, "utf8")));
}

/** 일부러 내는 실패를 상태 파일에 남기고 돌려준다(부른 쪽이 던진다). */
export function failOnPurpose(code: SharedRunFailureCode) {
  const state = readState();
  writeState({ ...state, failures: [...state.failures, { code }] });
  return new SharedRunFailure(code);
}

/** 정리가 실패로 끝난 결과. `besides`(setup이 일부러 낸 실패)는 정리의 실패가 아니라 노드에서 뺀다. */
export function failedCleanup(
  failure: unknown,
  besides?: unknown
): SharedCleanup {
  return {
    ended: false,
    failures: failureNodes(failure)
      .filter((node) => node !== besides)
      .map((node) => ({
        kind: node instanceof Error ? node.constructor.name : typeof node,
        ...(node instanceof Error &&
          "code" in node &&
          typeof node.code === "string" && { code: node.code }),
      })),
  };
}

export function recordCleanup(
  cleanup: SharedCleanup,
  after: SharedServerAfter
) {
  writeState({ ...readState(), cleanup, after });
}
