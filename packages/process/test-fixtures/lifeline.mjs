// 띄운 프로그램마다 싣는 파일이라 zod 스키마까지 싣는 패키지 입구 대신 실패 판정만 담은 입구를 가져온다.
import { failureCode, isDisconnect } from "@babojubot/contracts/failure";
import { afterOutput } from "../src/after-output.ts";
import { realClock } from "../src/clock.ts";
import { breakFake } from "./fake-end.ts";

/**
 * 이 프로그램의 끝까지 쥐는 연결. 연결을 돌려주지 않아 프로그램이 살아 있는 채 닫을 수 없다. 시험이 물으면 답하고, 끝내라고 하거나 시험
 * 쪽이 끊으면 끝난다. 끝내라는 말에는 `stoppedCode`로 끝난다.
 */
export function hold(port, name, then, stoppedCode = 0) {
  const line = process.getBuiltinModule("node:net").connect(port, "127.0.0.1");
  let ending = false;
  /** 끝이 정해지면 뒤에 온 말은 듣지 않는다. */
  const end = (code) => {
    ending = true;
    const leave = async () =>
      process.exit(await afterOutput(code, { urgent: realClock }));
    leave().catch(breakFake);
  };
  const say = (message) => line.write(`${message}\n`);
  const take = (message) => {
    if (ending) return;
    const [kind, ask] = message.split(" ");
    if (kind === "ok") then();
    else if (kind === "ping") say(`pong ${ask}`);
    else if (kind === "stop") end(stoppedCode);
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
  line.on("close", () => end(1));
  say(`hello ${name}`);
}
