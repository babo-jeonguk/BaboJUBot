// 띄운 프로그램마다 싣는 파일이라 zod 스키마까지 싣는 패키지 입구 대신 실패 판정만 담은 입구를 가져온다.
import { failureCode, isDisconnect } from "@babojubot/contracts/failure";

/**
 * 이 프로그램의 끝까지 쥐는 연결. 연결을 돌려주지 않아 프로그램이 살아 있는 채 닫을 수 없다. 시험이 물으면 답하고, 끝내라고 하거나 시험
 * 쪽이 끊으면 끝난다.
 */
export function hold(port, name, then) {
  const line = process.getBuiltinModule("node:net").connect(port, "127.0.0.1");
  const say = (message) => line.write(`${message}\n`);
  const take = (message) => {
    const [kind, ask] = message.split(" ");
    if (kind === "ok") then();
    else if (kind === "ping") say(`pong ${ask}`);
    else if (kind === "stop") process.exit(0);
  };
  let buffer = "";
  line.setEncoding("utf8");
  line.on("data", (chunk) => {
    const messages = (buffer + chunk).split("\n");
    buffer = messages.pop() ?? "";
    for (const message of messages) take(message);
  });
  line.on("error", (error) => {
    if (!isDisconnect(error))
      process.stderr.write(
        `[lifeline] ${name} failed (${failureCode(error)})\n`
      );
  });
  line.on("close", () => process.exit(1));
  say(`hello ${name}`);
}
