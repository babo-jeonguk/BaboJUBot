// 격리 확인 스크립트보다 먼저 도는 코드(`--import`). 컨테이너 안의 네트워크를 이 컴퓨터에서 대신한다: 장치는 loopback뿐이고(`os.ts`),
// 연결은 `net.ts`가 정한다. 장면 폴더는 이 모듈 주소의 `scene`으로 받는다(`scene.ts`).
import { registerHooks } from "node:module";
import { useSceneIn } from "./scene.ts";

useSceneIn(new URL(import.meta.url).searchParams.get("scene") ?? "");

const doubles = new Map([
  ["node:net", new URL("./net.ts", import.meta.url).href],
  ["node:os", new URL("./os.ts", import.meta.url).href],
]);
const here = new URL(".", import.meta.url).href;

registerHooks({
  resolve(specifier, context, nextResolve) {
    const url = doubles.get(specifier);
    return url === undefined || context.parentURL?.startsWith(here)
      ? nextResolve(specifier, context)
      : { url, shortCircuit: true };
  },
});
