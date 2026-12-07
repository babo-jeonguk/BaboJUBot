import { EventEmitter, once } from "node:events";
import { fileURLToPath } from "node:url";
import { awaitedLater, withOwner } from "@babojubot/process/test-cleanup";
import {
  startServerProcess,
  type ServerProcess,
} from "./support/server-process.ts";

// 공용 E2E API 서버. 모든 spec이 이 서버와 DB 하나를 같이 쓴다(화면 preview가 /api를 이 서버로 넘긴다).
// 서버의 수명은 Playwright의 webServer가 아니라 이 globalSetup이 연 소유자 범위(`withOwner`)가 가진다. webServer는 Windows에서
// 서버를 taskkill /F로 끝내 정리할 기회를 주지 않는다. globalSetup이 돌려준 정리 함수는 webServer(화면 preview)를 끄기 전에
// 불리므로, 범위를 끝내라고 알리고 그 정리(서버에 멈춤 요청, 정리 확인, 폴더 지우기, server-process.ts)를 마칠 때까지 기다린다.
// 정리에 실패하면 실행 전체가 실패한다. 테스트가 실패해도 정리는 같다. 정리 함수를 돌려주기 전(setup 중)에 실패하면 Playwright가
// 정리 함수를 모르므로 범위가 곧바로 끝나 정리하고, 준비의 실패와 정리 실패를 함께 던진다.

const main = fileURLToPath(
  new URL("../../server/src/main.ts", import.meta.url)
);
/** 화면 preview가 API를 넘기는 port(playwright.config.ts). */
export const sharedApiPort = 3199;
/**
 * 공용 서버의 가짜 연결 수. 서버는 부모의 `BABOJUBOT_*` 설정을 물려받지 않아(server-process.ts) 연결은 이것뿐이다. 연결별 설정을
 * 되돌리는 정리의 시한을 셈하는 시험(shared-settings.spec.ts)이 이 이름을 쓴다.
 */
export const sharedFakeProviders = 2;

/**
 * 공용 서버를 띄우고 정리 함수를 돌려준다. `afterStart`는 서버가 뜬 뒤 정리 함수를 돌려주기 전에 하는 일이며, 실패하면
 * 서버를 정리하고 그 실패를 던진다(정리도 실패하면 함께). 수명 시험(e2e/support/shared-server.spec.ts)이 다른 port와 함께 쓴다.
 */
export async function startSharedServer({
  port = sharedApiPort,
  afterStart,
}: {
  port?: number;
  afterStart?: (server: ServerProcess) => void | Promise<void>;
} = {}) {
  // 범위가 준비를 마쳤다는 알림(`started`)과, 정리 함수가 범위를 끝내라고 하는 알림(`teardown`). 범위 밖(Playwright의 준비·정리
  // 차례)이 범위를 여닫는 사건이라 소유자의 gate·신호(범위 안의 제품 코드·시험이 기다리는 것)가 아니다. 준비는 상태(`ready`)로도
  // 남겨 알림 뒤에 건 기다림도 놓치지 않는다. 끝내라는 알림의 기다림은 그 알림보다 먼저 건다.
  const scopeEvents = new EventEmitter();
  let ready = false;
  const teardown = once(scopeEvents, "teardown");
  const scope = awaitedLater(
    withOwner(async (owner) => {
      const server = await startServerProcess(owner, {
        entry: main,
        label: "공용 E2E 서버",
        env: {
          PORT: String(port),
          // 같은 가짜 adapter의 연결 둘로 프로바이더·모델 고르기를 검사한다(providers.spec.ts).
          BABOJUBOT_FAKE_PROVIDERS: String(sharedFakeProviders),
          // `fake-2`는 끼워 넣기를 못 하고 제품 로그인이 없어 준비안됨이다(provider-contract.spec.ts).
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
      await afterStart?.(server);
      ready = true;
      scopeEvents.emit("started");
      await teardown;
    })
  );
  // 준비가 실패하면 범위는 정리를 마친 뒤 그 실패로 끝난다(준비를 마쳤다는 알림은 오지 않는다).
  await Promise.race([
    (async () => {
      if (!ready) await once(scopeEvents, "started");
    })(),
    scope,
  ]);
  return () => {
    scopeEvents.emit("teardown");
    return scope;
  };
}

export default function globalSetup() {
  return startSharedServer();
}
