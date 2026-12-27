// `vi.mock("./credential-relay.ts")` factory가 불러오므로 그 모듈은 형으로만 불러온다.
import type * as relayModule from "./credential-relay.ts";
import type { CredentialRelay } from "./credential-relay.ts";

const issued = new WeakMap<object, string[]>();

/** 받은 중계가 대역으로 만든 것이 아니라 발급을 적지 않았다. */
export class GrantsNotRecorded extends Error {
  override readonly name = "GrantsNotRecorded";
  readonly code = "GRANTS_NOT_RECORDED";
  constructor() {
    super("the relay was not made by the double that records its grants");
  }
}

/**
 * 중계는 그대로 두고, 그 중계가 발급한 토큰만 차례로 적는다(`grantsOf`가 읽는다). 시험 파일에서:
 * `vi.mock("./credential-relay.ts", async (original) => (await import("./issued-grants-support.ts")).grantsRecorded(await original()))`.
 */
export function grantsRecorded(real: typeof relayModule): typeof relayModule {
  return {
    ...real,
    createCredentialRelay: (options) => {
      const relay = real.createCredentialRelay(options);
      const tokens: string[] = [];
      const recorded: CredentialRelay = {
        ...relay,
        grant: (input) => {
          const grant = relay.grant(input);
          tokens.push(grant.token);
          return grant;
        },
      };
      issued.set(recorded, tokens);
      return recorded;
    },
  };
}

/** 이 중계가 지금까지 발급한 토큰. */
export function grantsOf(relay: object | undefined): readonly string[] {
  const tokens = relay && issued.get(relay);
  if (!tokens) throw new GrantsNotRecorded();
  return tokens;
}
