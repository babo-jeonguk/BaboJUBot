/** 서버가 스스로 낸, 다른 뜻 있는 형에 들지 않는 실패. 화면에는 보이지 않고 로그와 원인으로만 남는다. */
export type ServerOperationFailureCode =
  | "PROVIDER_CONNECTION_MISSING"
  | "ISOLATION_CHECK_TIMED_OUT"
  | "ISOLATION_GATE_CLOSED"
  | "ISOLATION_ADDRESS_NOT_HOST"
  | "SESSION_HOME_MISMATCH"
  | "changed";

export class ServerOperationFailure extends Error {
  override readonly name = "ServerOperationFailure";
  readonly code: ServerOperationFailureCode;
  constructor(code: ServerOperationFailureCode, message: string) {
    super(message);
    this.code = code;
  }
}
