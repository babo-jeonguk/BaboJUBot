// 모델이 띄우는 명령의 대역: `node scene-command.ts <obeys|deaf> <port> <이름>`. 장면이 그 이름을 안 뒤 준비 줄을 내고 스스로 끝나지 않는다.
// `deaf`는 이름만 대고, 묻는 말에도 끝내라는 말에도 답하지 않는다.
import { once } from "node:events";
import { connect } from "node:net";
import { realClock } from "@babojubot/process";
import { afterOutput } from "@babojubot/process/after-output";
import { breakFake } from "@babojubot/process/fake-end";
import { hold } from "@babojubot/process/lifeline-holder";

const [kind, port, name = ""] = process.argv.slice(2);
const ready = () => console.log("ready");
if (kind === "obeys") hold(Number(port), name, ready);
else {
  const line = connect(Number(port), "127.0.0.1");
  line.write(`hello ${name}\n`);
  const end = async () =>
    process.exit(await afterOutput(1, { urgent: realClock }));
  line.on("close", () => {
    end().catch(breakFake);
  });
  await once(line, "data");
  ready();
}
