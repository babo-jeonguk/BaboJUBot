// `node:process`의 대역(`hooks.ts`가 잇는다). 이름으로 가져온 `chdir`의 앞뒤를 알린다. 다른 이름을 가져오면 불러오다 실패한다: 쓰는 것이 늘면 여기에 더한다.
import * as real from "node:process";
import { reportedSync } from "./operations.ts";

export const chdir = reportedSync("chdir", real.chdir);
