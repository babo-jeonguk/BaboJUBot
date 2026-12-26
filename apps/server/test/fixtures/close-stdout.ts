import { closeSync, openSync } from "node:fs";
import { devNull } from "node:os";
import { FakeFault } from "@babojubot/process/fake-end";

// 서버보다 먼저 돌아 stdout의 fd를 실제로 닫는다(스트림의 end는 Windows 관에서 부모에게 끝을 보내지 않는다). 빈 1번 자리는 곧바로 null
// 장치로 채워, 뒤에 여는 파일이 1번을 받아 서버 출력이 섞이지 않게 한다. 출력은 끝났지만 서버는 계속 돈다.
closeSync(1);
const filled = openSync(devNull, "w");
if (filled !== 1)
  throw new FakeFault({
    code: "SCENE_INVALID",
    scene: `the null device took fd ${filled}, not the closed stdout`,
  });
