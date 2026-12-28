/** 시작 선택이나 설정의 모양을 받을 수 없어 아무것도 열기 전에 거절한 까닭. */
export type ServerStartRefusal =
  | { code: "NOTIFICATION_CHANNEL_COUNT"; count: number }
  | { code: "PROVIDERS_AND_RUNTIME" }
  | { code: "HTTP_SERVER_IN_USE" }
  | { code: "PROVIDER_CONNECTIONS_INVALID"; reason: string }
  | { code: "SHUTDOWN_DEADLINE_INVALID"; value: string }
  /** 값에는 비밀번호가 섞여 있을 수 있어 몇째 값인지만 싣는다. */
  | { code: "PUBLIC_ORIGIN_INVALID"; position: number };

function startRefusalMessage(detail: ServerStartRefusal) {
  switch (detail.code) {
    case "NOTIFICATION_CHANNEL_COUNT":
      return `exactly one notification channel is supported, got ${detail.count}`;
    case "PROVIDERS_AND_RUNTIME":
      return "pass either providers or runtime, not both";
    case "HTTP_SERVER_IN_USE":
      return "the HTTP server already listens or was given to another start";
    case "PROVIDER_CONNECTIONS_INVALID":
      return detail.reason;
    case "SHUTDOWN_DEADLINE_INVALID":
      return `BABOJUBOT_SHUTDOWN_TIMEOUT_MS must be a whole number of milliseconds from 1 to 2147483647, got "${detail.value}"`;
    case "PUBLIC_ORIGIN_INVALID":
      return `BABOJUBOT_PUBLIC_ORIGINS must list exact origins such as https://research.example separated by commas (no path, trailing slash, wildcard, user info, uppercase or default port); entry ${detail.position} is not one`;
  }
}

export class ServerStartRefused extends Error {
  override readonly name = "ServerStartRefused";
  readonly code: ServerStartRefusal["code"];
  readonly detail: ServerStartRefusal;
  constructor(detail: ServerStartRefusal, options?: ErrorOptions) {
    super(startRefusalMessage(detail), options);
    this.code = detail.code;
    this.detail = detail;
  }
}
