import { readFileSync, writeFileSync } from "node:fs";
import type { ClusterEnd } from "@babojubot/db/admin";
import { failureNodes } from "@babojubot/process/test-support";

// 안쪽 실행이 바깥 시험(../shared-server.spec.ts)에 넘기는 상태 파일(SHARED_SERVER_RUN_STATE)의 모양과, 안쪽 실행이 일부러 내는 실패.
// 시험 파일(`*.check.*`)과 따로 두어 바깥 시험이 불러도 안쪽 시험을 등록하지 않는다.

/** 안쪽 실행이 일부러 내는 실패: 본문의 실패, 공용 서버를 띄운 뒤 setup의 실패. */
export type SharedRunFailureCode = "BODY_FAILED" | "SETUP_FAILED";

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

/** 공용 서버 정리의 결과. 실패했으면 그 실패 나무의 노드마다 종류(class 이름)와 code(있으면)를 나무 차례대로 적는다. */
export type SharedCleanup =
  | { ended: true }
  | { ended: false; failures: { kind: string; code?: string }[] };

/** 정리가 끝난 뒤 본 서버의 종료 코드와 그 Postgres의 끝. */
export type SharedServerAfter = {
  serverExit: number | null;
  postgres: ClusterEnd["end"];
};

/** setup이 띄운 공용 서버, 안쪽 실행이 일부러 낸 실패(낸 차례대로), 정리가 끝나면 그 결과와 남은 것. */
export type SharedRunState = {
  url: string;
  folder: string;
  failures: { code: SharedRunFailureCode }[];
  cleanup?: SharedCleanup;
  after?: SharedServerAfter;
};

export const stateFile = () => process.env.SHARED_SERVER_RUN_STATE!;

export function writeState(state: SharedRunState) {
  writeFileSync(stateFile(), JSON.stringify(state));
}

/** 바깥 시험은 자기가 정한 파일(`file`)을 읽는다. */
export function readState(file = stateFile()) {
  return JSON.parse(readFileSync(file, "utf8")) as SharedRunState;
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
