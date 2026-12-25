import type { Unverifiable } from "@babojubot/files";

/** 이 패키지에서 다른 뜻 있는 형에 들지 않는 실패의 종류. 로그와 시험은 글이 아니라 이 값으로 가른다. */
export type RuntimeFailureCode =
  | "CONFIG_SCRIPT_NOT_STARTED"
  | "UNKNOWN_PROVIDER_CONNECTION"
  | "CONNECTION_HAS_NO_LOGIN"
  | "LOGIN_REFRESH_STILL_EXPIRED"
  | "LOGIN_TOKEN_MISSING"
  | "LOGIN_ACCOUNT_MISSING"
  | "CONTAINER_MOUNT_PATH_COMMA"
  | "LEFTOVER_CONTAINERS_NOT_REMOVED"
  | "credential_echoed"
  | "CREDENTIAL_RELAY_REVOKED"
  | "CREDENTIAL_GRANT_REFUSED"
  | "CREDENTIAL_INJECTION_EMPTY"
  | "START_QUEUE_ABORTED"
  | "LAUNCH_ERROR_NOT_REPORTED"
  | "interface_address_unreadable"
  | "RELAY_NO_ADDRESS"
  | "RELAY_CONNECT_TIMEOUT"
  | "relay_not_ready"
  | "relay_closed"
  | "relay_folder_kept"
  | "RELAY_REVERSE_CONNECTION_TIMEOUT"
  | "closed_without_answer"
  | "attempt_folder_removing"
  | "folder_absent"
  | "changed"
  | "output_not_closed"
  | "RECORDED_GROUP_STILL_RUNNING"
  | "REMAINING_GROUP_UNIDENTIFIED"
  | "REMAINING_PROCESS_UNIDENTIFIED"
  | "RECORDED_START_TOO_COARSE"
  | "ORPHAN_GROUP_UNAUTHENTICATED"
  | `folder_${Unverifiable}`;

export class RuntimeFailure extends Error {
  override readonly name = "RuntimeFailure";
  readonly code: RuntimeFailureCode;
  constructor(
    code: RuntimeFailureCode,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.code = code;
  }
}
