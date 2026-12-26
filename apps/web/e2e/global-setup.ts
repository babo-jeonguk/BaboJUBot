import { fileURLToPath } from "node:url";
import type { TieredOwner } from "@babojubot/process/test-cleanup";
import { runSuiteSetup } from "@babojubot/process/test-runner-adapter";
import { startServerProcess } from "./support/server-process.ts";

// 공용 E2E API 서버. 모든 spec이 이 서버와 DB 하나를 같이 쓴다(화면 preview가 /api를 이 서버로 넘긴다).
// 수명은 webServer가 아니라 이 globalSetup의 스위트 소유자가 가진다: webServer는 Windows에서 서버를 taskkill /F로 끝내 정리할 기회를 주지 않는다.
// 돌려준 정리 함수는 webServer를 끄기 전에 불리므로 소유자의 정리(server-process.ts)를 마칠 때까지 기다리고, 정리 실패는 실행 전체의 실패다.

const main = fileURLToPath(
  new URL("../../server/src/main.ts", import.meta.url)
);
/** 화면 preview가 API를 넘기는 port(playwright.config.ts). */
export const sharedApiPort = 3199;
/** 서버는 부모의 `BABOJUBOT_*` 설정을 물려받지 않아(server-process.ts) 공용 서버의 연결은 이것뿐이다. */
export const sharedFakeProviders = 2;

export const startSharedServer = (owner: TieredOwner, port = sharedApiPort) =>
  startServerProcess(owner, {
    command: [process.execPath, main],
    label: "공용 E2E 서버",
    env: {
      PORT: String(port),
      // 같은 가짜 adapter의 연결 둘로 프로바이더·모델 고르기를 검사한다(providers.spec.ts).
      BABOJUBOT_FAKE_PROVIDERS: String(sharedFakeProviders),
      BABOJUBOT_FAKE_PROVIDER_SETTINGS: JSON.stringify({
        "fake-2": {
          capabilities: { steer: false },
          readiness: {
            status: "not_ready",
            reason: "product_login_missing",
          },
        },
      }),
    },
  });

export default function globalSetup() {
  return runSuiteSetup(async (owner) => {
    await startSharedServer(owner);
  });
}
