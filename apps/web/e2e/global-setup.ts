import { EventEmitter, once } from "node:events";
import { fileURLToPath } from "node:url";
import { awaitedLater, withOwner } from "@babojubot/process/test-cleanup";
import {
  startServerProcess,
  type ServerProcess,
} from "./support/server-process.ts";

// 공용 E2E API 서버. 모든 spec이 이 서버와 DB 하나를 같이 쓴다(화면 preview가 /api를 이 서버로 넘긴다).
// 수명은 webServer가 아니라 이 globalSetup의 소유자 범위(`withOwner`)가 가진다: webServer는 Windows에서 서버를 taskkill /F로 끝내 정리할 기회를 주지 않는다.
// 돌려준 정리 함수는 webServer를 끄기 전에 불리므로 범위의 정리(server-process.ts)를 마칠 때까지 기다리고, 정리 실패는 실행 전체의 실패다.

const main = fileURLToPath(
  new URL("../../server/src/main.ts", import.meta.url)
);
/** 화면 preview가 API를 넘기는 port(playwright.config.ts). */
export const sharedApiPort = 3199;
/** 서버는 부모의 `BABOJUBOT_*` 설정을 물려받지 않아(server-process.ts) 공용 서버의 연결은 이것뿐이다. */
export const sharedFakeProviders = 2;

export async function startSharedServer({
  port = sharedApiPort,
  afterStart,
}: {
  port?: number;
  afterStart?: (server: ServerProcess) => void | Promise<void>;
} = {}) {
  // 범위 밖(Playwright의 준비·정리 차례)이 범위를 여닫는 사건이라 소유자의 gate·신호가 아니라 EventEmitter로 알린다.
  // 준비는 상태(`ready`)로도 남겨 알림 뒤에 건 기다림도 놓치지 않고, 끝내라는 알림의 기다림은 그 알림보다 먼저 건다.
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
  // 준비가 실패하면 Playwright는 정리 함수를 모르므로, 범위가 정리를 마친 뒤 그 실패(정리도 실패하면 함께)로 끝난다.
  // 준비를 마쳤다는 알림은 오지 않는다.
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
