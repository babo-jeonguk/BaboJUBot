// 시험용 DB가 뜨지 못한 상황. 실제 globalSetup처럼 embedded Postgres를 싣는 모듈을 실은 뒤 실패한다.
import "@babojubot/db";
import { IntendedFailure } from "./intended-failure.ts";
import { record } from "./run-record.ts";

export default function brokenSetup() {
  const failure = new IntendedFailure("INTENDED_SETUP_FAILURE");
  record({ event: "setup-failed", code: failure.code });
  throw failure;
}
