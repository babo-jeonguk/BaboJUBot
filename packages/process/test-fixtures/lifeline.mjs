// 띄운 프로그램마다 싣는 파일이라 zod 스키마까지 싣는 패키지 입구 대신 실패 판정만 담은 입구를 가져온다.
import { failureCode, isDisconnect } from "@babojubot/contracts/failure";

export function hold(port, name, then) {
  const line = process.getBuiltinModule("node:net").connect(port, "127.0.0.1");
  line.on("error", (error) => {
    if (!isDisconnect(error))
      process.stderr.write(
        `[lifeline] ${name} failed (${failureCode(error)})\n`
      );
  });
  line.write(`${name}\n`);
  line.once("data", then);
}
