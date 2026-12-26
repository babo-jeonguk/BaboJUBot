/** 진단은 문구 대신 이 code로 남기고(`failureCode`), 문구는 사용자가 읽고 고치도록 그대로 둔다. */
export type EmbeddedFailureCode =
  | "EMBEDDED_SETTING_UNSUPPORTED"
  | "EMBEDDED_EXITED_BEFORE_READY"
  | "EMBEDDED_CREATE_FAILED"
  | "EMBEDDED_POSTGRES_UNKNOWN"
  | "EMBEDDED_POSTGRES_UNCONFIRMED"
  | "EMBEDDED_STOP_TIMEOUT"
  | "EMBEDDED_END_UNCONFIRMED"
  | "EMBEDDED_PIPE_NOT_MADE"
  | "EMBEDDED_STATUS_UNKNOWN"
  | "EMBEDDED_PG_CTL_TIMEOUT"
  | "EMBEDDED_PG_CTL_NO_EXIT"
  | "EMBEDDED_SOCKET_PATH_TOO_LONG"
  | "EMBEDDED_FOLDER_NOT_PRIVATE"
  | "EMBEDDED_NO_OWNER_FOLDER"
  | "EMBEDDED_OWNER_NO_ANSWER"
  | "EMBEDDED_OWNER_UNCHECKED"
  | "EMBEDDED_IN_USE"
  | "EMBEDDED_OWNER_CLOSE_FAILED"
  | "EMBEDDED_OWNERSHIP_CONTESTED"
  | "EMBEDDED_LOCAL_SQL_TIMEOUT"
  | "EMBEDDED_DATA_DIRECTORY_NO_ANSWER"
  | "EMBEDDED_INIT_TIMEOUT"
  | "EMBEDDED_INIT_END_UNCONFIRMED"
  | "EMBEDDED_INIT_TARGET_CONFLICT"
  | "EMBEDDED_INIT_PUBLISH_FAILED";

/** 정지한 Postgres의 끝을 확인하지 못한 까닭: `held`는 아직 쥔 프로세스가 있고, `no-evidence`는 볼 통로가 없고, `unreadable`은 보지 못했다. */
export type EndUnconfirmedReason = "held" | "no-evidence" | "unreadable";

/** initdb를 돌린 옆 폴더의 끝: 만들지 않음, 지움, 남김(끝을 확인하지 못했거나 옮기지 못한 cluster), 지우지 못함. */
export type InitStage =
  | { stage: "not-created" | "removed" }
  | { stage: "kept" | "removal-failed"; stagePath: string };

/** 시한에 끊은 단계에서 보낸 명령의 처리 여부: 보내기 전, 답을 받음, 보냈으나 모름. */
export type LocalSqlCommandOutcome = "not-sent" | "acknowledged" | "unknown";
export type LocalSqlOperation = "data-directory" | "ensure-database";
export type LocalSqlPhase = "connect" | "show" | "catalog" | "create" | "end";

/** code마다 문구에 든 값 가운데 부르는 쪽이 가르는 것을 함께 싣는다. code로 좁히면 그 값이 정해진다. */
export type EmbeddedFailureDetail =
  | { code: "EMBEDDED_IN_USE"; ownerPid: number }
  | {
      code: "EMBEDDED_POSTGRES_UNKNOWN" | "EMBEDDED_POSTGRES_UNCONFIRMED";
      postgresPid: number;
    }
  | { code: "EMBEDDED_STOP_TIMEOUT"; stopSeconds: number }
  | {
      code: "EMBEDDED_END_UNCONFIRMED";
      why: EndUnconfirmedReason;
    }
  | {
      /** Postgres의 끝을 알릴 통로를 만들지 못했다. */
      code: "EMBEDDED_PIPE_NOT_MADE";
      exitCode: number | null;
      signal: string | null;
    }
  | {
      code: "EMBEDDED_PG_CTL_NO_EXIT";
      /** pg_ctl의 첫 인수(`start`·`status`·`stop`). */
      command: string;
      /** 끝낸 신호(`null`이면 끝난 모양을 모름). 종료 code가 없어 답으로 읽지 않는다. */
      signal: string | null;
    }
  | ({
      code: "EMBEDDED_CREATE_FAILED";
      /** initdb가 스스로 끝났다. initdb는 띄운 postgres를 기다린 뒤 끝난다. */
      treeEnd: "confirmed";
    } & InitStage)
  | {
      code: "EMBEDDED_INIT_TIMEOUT";
      limitMs: number;
      /** 시한에 initdb만 끊어 그것이 띄운 postgres가 남았을 수 있다. 그래서 옆 폴더를 남긴다. */
      treeEnd: "unconfirmed";
      stage: "kept";
      stagePath: string;
    }
  | {
      code: "EMBEDDED_INIT_END_UNCONFIRMED";
      /** 시한이 아닌 신호로 끝났거나(둘 다 `null`이면 끝난 모양을 모름) 끝난 뒤에도 출력이 닫히지 않았다. initdb가 띄운 postgres가 남았는지 몰라 옆 폴더를 남긴다. */
      exitCode: number | null;
      signal: string | null;
      outputOpen: boolean;
      treeEnd: "unconfirmed";
      stage: "kept";
      stagePath: string;
    }
  | ({
      code: "EMBEDDED_INIT_TARGET_CONFLICT";
      /** `prepare`는 initdb 전, `publish`는 만든 cluster를 옮기려던 때다. */
      phase: "prepare" | "publish";
      target: "nonempty" | "not-folder";
    } & InitStage)
  | ({
      code: "EMBEDDED_INIT_PUBLISH_FAILED";
      /** `reservation`은 빈 폴더 치우기, `rename`은 옮기기다. */
      reason: "reservation" | "rename";
      errorCode: string;
    } & InitStage)
  | {
      code: "EMBEDDED_EXITED_BEFORE_READY";
      /** `port_taken`은 Postgres 로그가 127.0.0.1 port를 잡지 못했다고 쓴 경우뿐이다. */
      reason: "port_taken" | "unclassified";
      logTail: string;
    }
  | {
      code: "EMBEDDED_LOCAL_SQL_TIMEOUT";
      operation: LocalSqlOperation;
      phase: LocalSqlPhase;
      limitMs: number;
      /** 이쪽 연결이 닫힌 것을 보았는지. 서버의 명령이 끝났다는 뜻은 아니다. */
      connectionEnd: "confirmed" | "unconfirmed";
      commandOutcome: LocalSqlCommandOutcome;
    }
  | {
      code: Exclude<
        EmbeddedFailureCode,
        | "EMBEDDED_IN_USE"
        | "EMBEDDED_POSTGRES_UNKNOWN"
        | "EMBEDDED_POSTGRES_UNCONFIRMED"
        | "EMBEDDED_STOP_TIMEOUT"
        | "EMBEDDED_END_UNCONFIRMED"
        | "EMBEDDED_PIPE_NOT_MADE"
        | "EMBEDDED_PG_CTL_NO_EXIT"
        | "EMBEDDED_EXITED_BEFORE_READY"
        | "EMBEDDED_LOCAL_SQL_TIMEOUT"
        | "EMBEDDED_CREATE_FAILED"
        | "EMBEDDED_INIT_TIMEOUT"
        | "EMBEDDED_INIT_END_UNCONFIRMED"
        | "EMBEDDED_INIT_TARGET_CONFLICT"
        | "EMBEDDED_INIT_PUBLISH_FAILED"
      >;
    };

export class EmbeddedPostgresFailure extends Error {
  override readonly name = "EmbeddedPostgresFailure";
  readonly code: EmbeddedFailureCode;
  readonly detail: EmbeddedFailureDetail;
  constructor(
    detail: EmbeddedFailureDetail,
    message: string,
    options?: ErrorOptions
  ) {
    super(message, options);
    this.code = detail.code;
    this.detail = detail;
  }
}
