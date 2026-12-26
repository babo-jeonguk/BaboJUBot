// 서버 진입점 시험의 preload(`node --import`): 이 프로세스의 DB pool은 닫기(`end`)가 실제로 닫은 뒤 실패를 알린다.
// `pg`의 prototype은 그대로 두고, `pg`를 가져오는 모듈(DB 패키지, drizzle)이 `Pool`만 바꾼 이 모듈을 받는다(서버가 db와 같은 판의 `pg`를 직접 둔다).
// 실패시킨 닫기는 그 pool의 연결 주소로 `FAIL_DATABASE_CLOSE_RECORD`(그 시험 폴더의 파일)에 한 줄씩 남는다.
import { appendFileSync } from "node:fs";
import { registerHooks } from "node:module";
import { FakeFault } from "@babojubot/process/fake-end";
import pg from "pg";

const configured = process.env.FAIL_DATABASE_CLOSE_RECORD;
if (!configured)
  throw new FakeFault({
    code: "SETTING_MISSING",
    setting: "FAIL_DATABASE_CLOSE_RECORD",
  });
const record: string = configured;

class InjectedCloseFailure extends Error {
  override readonly name = "InjectedCloseFailure";
  readonly code = "INJECTED_CLOSE_FAILURE";
  constructor() {
    super("injected: closing the database failed");
  }
}

class Pool extends pg.Pool {
  override end(): Promise<void>;
  override end(callback: () => void): void;
  override end(callback?: () => void): Promise<void> | void {
    // 제품은 Promise를 돌려주는 갈래만 부른다. 콜백 갈래는 그대로 넘긴다.
    if (callback) return super.end(callback);
    const target = `pool end ${String(this.options.connectionString)}`;
    return super.end().then(() => {
      appendFileSync(record, `${target}\n`);
      throw new InjectedCloseFailure();
    });
  }
}

export default { ...pg, Pool };

registerHooks({
  resolve(specifier, context, nextResolve) {
    // 이 모듈이 가져오는 진짜 `pg`만 그대로 찾는다.
    if (specifier === "pg" && context.parentURL !== import.meta.url)
      return { url: import.meta.url, shortCircuit: true };
    return nextResolve(specifier, context);
  },
});
