// 모델이 띄우는 명령의 대역: `node scene-command.ts <obeys|quiet|deaf> <port> <이름>`. 장면이 그 이름을 안 뒤 준비 줄을 내고 스스로 끝나지
// 않는다. `quiet`은 묻는 말에 답하지 않고 끝내라는 말만 듣는다. `deaf`는 이름만 대고 둘 다 듣지 않는다.
import { once } from "node:events";
import { connect } from "node:net";
import { createInterface } from "node:readline";
import { hold } from "@babojubot/process/lifeline-holder";

const [kind, port, name = ""] = process.argv.slice(2);
const ready = () => console.log("ready");
if (kind === "obeys") hold(Number(port), name, ready);
else {
  const line = connect(Number(port), "127.0.0.1");
  line.write(`hello ${name}\n`);
  line.on("close", () => process.exit(1));
  await once(line, "data");
  if (kind === "quiet")
    createInterface({ input: line }).on("line", (told) => {
      if (told === "stop") process.exit(0);
    });
  ready();
}
