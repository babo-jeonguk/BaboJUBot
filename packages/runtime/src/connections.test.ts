import { realClock } from "@babojubot/process";
import { describe, expect, it } from "vitest";
import { createConnection } from "./index.ts";
import { RuntimeFailure } from "./providers/runtime-failure.ts";
import { failureOf } from "@babojubot/process/testing";

// 연결 이름은 사용자 설정(BABOJUBOT_PROVIDERS)과 로그인 명령 인수에서 온다.
// 모든 객체가 물려받는 이름(constructor·toString)도 정한 종류 밖이면 알 수 없는 연결로 거절한다.
describe("createConnection", () => {
  it.each(["constructor", "toString", "constructor:work", "nobody"])(
    "refuses the unknown connection %s",
    (name) => {
      expect(() =>
        createConnection(name, {
          dataDir: "/unused",
          clock: realClock,
          now: () => new Date(),
        })
      ).toThrow(
        failureOf(RuntimeFailure, { code: "UNKNOWN_PROVIDER_CONNECTION" })
      );
    }
  );
});
