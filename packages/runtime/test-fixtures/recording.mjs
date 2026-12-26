// 시뮬레이터가 --recording <파일>을 받으면 실제 출력의 정제본(*-recorded.json)을 그대로 내보낸다. 동작은 시뮬레이터가 연기한다.
import { readFile } from "node:fs/promises";
import { FakeFault } from "@babojubot/process/fake-end";

const at = process.argv.indexOf("--recording");
const file = at < 0 ? null : process.argv[at + 1];
if (file === undefined)
  throw new FakeFault({ code: "SETTING_MISSING", setting: "--recording" });
export const recording =
  file === null ? null : JSON.parse(await readFile(file, "utf8"));
export const bind = (frame, session, turn = "turn-one") =>
  JSON.parse(
    JSON.stringify(frame)
      .replaceAll("<session>", session)
      .replaceAll("<turn>", turn)
  );
