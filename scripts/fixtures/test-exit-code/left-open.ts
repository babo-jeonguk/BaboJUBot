// 정리가 끝난 뒤에도 타이머가 프로세스를 붙드는 상황. 실제 globalSetup처럼 embedded Postgres를 싣는 모듈을 싣는다.
import "@babojubot/db";

export default function leftOpen() {
  setInterval(() => {}, 60_000);
}
